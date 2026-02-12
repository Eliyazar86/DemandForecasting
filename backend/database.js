const sql = require('mssql');
require('dotenv').config();

const config = {
    server: process.env.DB_SERVER,
    database: process.env.DB_DATABASE,
    port: parseInt(process.env.DB_PORT) || 1433,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: {
        encrypt: false,
        trustServerCertificate: true,
        requestTimeout: 60000,
        connectionTimeout: 30000
    },
    pool: {
        max: 10,
        min: 2,
        idleTimeoutMillis: 30000
    }
};

let pool = null;

async function getPool() {
    if (!pool) {
        pool = await sql.connect(config);
        console.log(`Connected to ${config.database} on ${config.server}`);
    }
    return pool;
}

async function closePool() {
    if (pool) {
        await pool.close();
        pool = null;
    }
}

// 1. Dashboard summary — item counts, alert counts, avg turnover
async function getDashboardSummary(location) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .query(`
            -- Total distinct items with issuance activity (last 24 months)
            SELECT
                (SELECT COUNT(DISTINCT m.itemnum)
                 FROM matusetrans m
                 WHERE m.storeloc = @location
                   AND m.issuetype = 'ISSUE'
                   AND m.actualdate >= DATEADD(MONTH, -24, GETDATE())) AS activeItems,

                -- Total distinct items in stock
                (SELECT COUNT(DISTINCT ib.itemnum)
                 FROM invbalances ib
                 WHERE ib.location = @location
                   AND ib.curbal > 0) AS itemsInStock,

                -- Total issuances last 12 months
                (SELECT COUNT(*)
                 FROM matusetrans m
                 WHERE m.storeloc = @location
                   AND m.issuetype = 'ISSUE'
                   AND m.actualdate >= DATEADD(MONTH, -12, GETDATE())) AS totalIssuances12m,

                -- Total units issued last 12 months
                (SELECT ISNULL(SUM(ABS(m.quantity)), 0)
                 FROM matusetrans m
                 WHERE m.storeloc = @location
                   AND m.issuetype = 'ISSUE'
                   AND m.actualdate >= DATEADD(MONTH, -12, GETDATE())) AS totalUnitsIssued12m
        `);
    return result.recordset[0];
}

// 2. Top demand items — top N by usage volume
async function getTopDemandItems(location, months = 12, limit = 20) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .input('months', sql.Int, months)
        .query(`
            WITH stock AS (
                SELECT itemnum, SUM(CASE WHEN curbal > 0 THEN curbal ELSE 0 END) AS curbal
                FROM invbalances WHERE location = @location
                GROUP BY itemnum
            )
            SELECT TOP ${parseInt(limit)}
                m.itemnum,
                i.description,
                COUNT(*) AS transactionCount,
                SUM(ABS(m.quantity)) AS totalQtyIssued,
                ROUND(SUM(ABS(m.quantity)) / ${parseInt(months)}.0, 1) AS avgMonthlyDemand,
                MAX(m.actualdate) AS lastIssuance,
                ISNULL(s.curbal, 0) AS currentStock,
                CASE
                    WHEN ISNULL(s.curbal, 0) = 0 THEN 0
                    WHEN SUM(ABS(m.quantity)) / ${parseInt(months)}.0 / 30.0 = 0 THEN 9999
                    ELSE ROUND(ISNULL(s.curbal, 0) / (SUM(ABS(m.quantity)) / ${parseInt(months)}.0 / 30.0), 0)
                END AS daysOfStockRemaining
            FROM matusetrans m
            JOIN item i ON m.itemnum = i.itemnum
            LEFT JOIN stock s ON m.itemnum = s.itemnum
            WHERE m.storeloc = @location
              AND m.issuetype = 'ISSUE'
              AND m.actualdate >= DATEADD(MONTH, -@months, GETDATE())
            GROUP BY m.itemnum, i.description, s.curbal
            ORDER BY totalQtyIssued DESC
        `);
    return result.recordset;
}

// 3. Item history — monthly issuance trend for a specific item
async function getItemHistory(itemnum, location, months = 24) {
    const db = await getPool();
    const result = await db.request()
        .input('itemnum', sql.NVarChar, itemnum)
        .input('location', sql.NVarChar, location)
        .input('months', sql.Int, months)
        .query(`
            SELECT
                YEAR(m.actualdate) AS yr,
                MONTH(m.actualdate) AS mo,
                FORMAT(m.actualdate, 'yyyy-MM') AS period,
                COUNT(*) AS transactionCount,
                SUM(ABS(m.quantity)) AS totalQty
            FROM matusetrans m
            WHERE m.itemnum = @itemnum
              AND m.storeloc = @location
              AND m.issuetype = 'ISSUE'
              AND m.actualdate >= DATEADD(MONTH, -@months, GETDATE())
            GROUP BY YEAR(m.actualdate), MONTH(m.actualdate), FORMAT(m.actualdate, 'yyyy-MM')
            ORDER BY yr, mo
        `);

    // Also get current stock and item details (aggregate across siteids)
    const stockResult = await db.request()
        .input('itemnum', sql.NVarChar, itemnum)
        .input('location', sql.NVarChar, location)
        .query(`
            SELECT
                i.itemnum,
                i.description,
                ISNULL((SELECT SUM(CASE WHEN curbal > 0 THEN curbal ELSE 0 END)
                        FROM invbalances WHERE itemnum = @itemnum AND location = @location), 0) AS currentStock,
                ISNULL((SELECT MAX(minlevel) FROM inventory WHERE itemnum = @itemnum AND location = @location), 0) AS minLevel,
                ISNULL((SELECT MAX(maxlevel) FROM inventory WHERE itemnum = @itemnum AND location = @location), 0) AS maxLevel
            FROM item i
            WHERE i.itemnum = @itemnum
        `);

    return {
        monthly: result.recordset,
        item: stockResult.recordset[0] || null
    };
}

// 4. Stockout alerts — items at risk sorted by urgency
async function getStockoutAlerts(location) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .query(`
            WITH demand AS (
                SELECT
                    m.itemnum,
                    SUM(ABS(m.quantity)) AS totalQty6m,
                    ROUND(SUM(ABS(m.quantity)) / 180.0, 4) AS avgDailyDemand
                FROM matusetrans m
                WHERE m.storeloc = @location
                  AND m.issuetype = 'ISSUE'
                  AND m.actualdate >= DATEADD(MONTH, -6, GETDATE())
                GROUP BY m.itemnum
                HAVING SUM(ABS(m.quantity)) > 0
            ),
            stock AS (
                SELECT itemnum, SUM(CASE WHEN curbal > 0 THEN curbal ELSE 0 END) AS curbal
                FROM invbalances WHERE location = @location
                GROUP BY itemnum
            ),
            inv AS (
                SELECT itemnum, MAX(minlevel) AS minlevel, MAX(maxlevel) AS maxlevel
                FROM inventory WHERE location = @location
                GROUP BY itemnum
            )
            SELECT
                d.itemnum,
                i.description,
                ISNULL(s.curbal, 0) AS currentStock,
                d.avgDailyDemand,
                d.totalQty6m,
                ROUND(d.totalQty6m / 6.0, 1) AS avgMonthlyDemand,
                CASE
                    WHEN d.avgDailyDemand = 0 THEN 9999
                    ELSE ROUND(ISNULL(s.curbal, 0) / d.avgDailyDemand, 0)
                END AS daysRemaining,
                ISNULL(inv.minlevel, 0) AS minLevel,
                ISNULL(inv.maxlevel, 0) AS maxLevel,
                CASE
                    WHEN ISNULL(s.curbal, 0) = 0 THEN 'CRITICAL'
                    WHEN d.avgDailyDemand > 0 AND ISNULL(s.curbal, 0) / d.avgDailyDemand < 14 THEN 'CRITICAL'
                    WHEN d.avgDailyDemand > 0 AND ISNULL(s.curbal, 0) / d.avgDailyDemand < 30 THEN 'HIGH'
                    WHEN d.avgDailyDemand > 0 AND ISNULL(s.curbal, 0) / d.avgDailyDemand < 60 THEN 'MEDIUM'
                    ELSE 'LOW'
                END AS riskLevel
            FROM demand d
            JOIN item i ON d.itemnum = i.itemnum
            LEFT JOIN stock s ON d.itemnum = s.itemnum
            LEFT JOIN inv ON d.itemnum = inv.itemnum
            WHERE ISNULL(s.curbal, 0) / CASE WHEN d.avgDailyDemand = 0 THEN 1 ELSE d.avgDailyDemand END < 60
               OR ISNULL(s.curbal, 0) = 0
            ORDER BY
                CASE
                    WHEN ISNULL(s.curbal, 0) = 0 THEN 0
                    WHEN d.avgDailyDemand > 0 AND ISNULL(s.curbal, 0) / d.avgDailyDemand < 14 THEN 1
                    WHEN d.avgDailyDemand > 0 AND ISNULL(s.curbal, 0) / d.avgDailyDemand < 30 THEN 2
                    ELSE 3
                END,
                d.avgDailyDemand DESC
        `);
    return result.recordset;
}

// 5. ABC analysis — Pareto categorization
async function getABCAnalysis(location, months = 12) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .input('months', sql.Int, months)
        .query(`
            WITH usage AS (
                SELECT
                    m.itemnum,
                    i.description,
                    SUM(ABS(m.quantity)) AS totalQty,
                    COUNT(*) AS transactionCount,
                    SUM(ABS(m.quantity) * ISNULL(m.unitcost, 0)) AS totalValue
                FROM matusetrans m
                JOIN item i ON m.itemnum = i.itemnum
                WHERE m.storeloc = @location
                  AND m.issuetype = 'ISSUE'
                  AND m.actualdate >= DATEADD(MONTH, -@months, GETDATE())
                GROUP BY m.itemnum, i.description
            ),
            ranked AS (
                SELECT *,
                    SUM(totalValue) OVER (ORDER BY totalValue DESC) AS runningTotal,
                    SUM(totalValue) OVER () AS grandTotal,
                    ROW_NUMBER() OVER (ORDER BY totalValue DESC) AS rn,
                    COUNT(*) OVER () AS totalItems
                FROM usage
            )
            SELECT
                itemnum,
                description,
                totalQty,
                transactionCount,
                ROUND(totalValue, 2) AS totalValue,
                ROUND(runningTotal * 100.0 / NULLIF(grandTotal, 0), 2) AS cumulativePercent,
                ROUND(rn * 100.0 / totalItems, 2) AS itemPercent,
                CASE
                    WHEN runningTotal * 100.0 / NULLIF(grandTotal, 0) <= 80 THEN 'A'
                    WHEN runningTotal * 100.0 / NULLIF(grandTotal, 0) <= 95 THEN 'B'
                    ELSE 'C'
                END AS category
            FROM ranked
            ORDER BY totalValue DESC
        `);
    return result.recordset;
}

// 6. Current stock levels (aggregated across siteids)
async function getCurrentStock(location) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .query(`
            WITH stock AS (
                SELECT itemnum, SUM(CASE WHEN curbal > 0 THEN curbal ELSE 0 END) AS curbal,
                       MAX(lastissuedate) AS lastissuedate
                FROM invbalances WHERE location = @location
                GROUP BY itemnum
                HAVING SUM(CASE WHEN curbal > 0 THEN curbal ELSE 0 END) > 0
            ),
            inv AS (
                SELECT itemnum, MAX(minlevel) AS minlevel, MAX(maxlevel) AS maxlevel
                FROM inventory WHERE location = @location
                GROUP BY itemnum
            )
            SELECT
                s.itemnum,
                i.description,
                s.curbal AS currentStock,
                ISNULL(inv.minlevel, 0) AS minLevel,
                ISNULL(inv.maxlevel, 0) AS maxLevel,
                s.lastissuedate
            FROM stock s
            JOIN item i ON s.itemnum = i.itemnum
            LEFT JOIN inv ON s.itemnum = inv.itemnum
            ORDER BY s.curbal DESC
        `);
    return result.recordset;
}

// ===================== AX INTEGRATION =====================

// Mapping: Maximo storeroom → AX companies + service warehouses + main parts stores
const AX_LOCATION_MAP = {
    'SERVICE-P6SWS': {
        companies: ['gbe', 'hapl'],
        serviceWarehouses: ['P6SWS', 'P4SWS', 'P5SWS'],
        mainStores: ['P1', 'P4', 'P6'],
        axDb: 'AX_GB_LIVE_60'
    },
    'SERVICE-P9SWS': {
        companies: ['mv'],
        serviceWarehouses: ['P9SWS', 'P7SWS'],
        mainStores: ['P1', 'P7', 'P9'],
        axDb: 'AX_GB_LIVE_60'
    }
};

// Get AX stock for all items at a location (service stores aggregated)
async function getAXStock(location) {
    const mapping = AX_LOCATION_MAP[location];
    if (!mapping) return [];

    const db = await getPool();
    const companyList = mapping.companies.map(c => `'${c}'`).join(',');
    const whList = mapping.serviceWarehouses.map(w => `'${w}'`).join(',');

    const result = await db.request().query(`
        SELECT
            s.ITEMID AS itemnum,
            SUM(s.POSTEDQTY) AS axPostedQty,
            SUM(s.AVAILPHYSICAL) AS axAvailPhysical,
            SUM(s.RESERVPHYSICAL) AS axReserved,
            SUM(s.ONORDER) AS axOnOrder
        FROM ${mapping.axDb}.dbo.INVENTSUM s
        WHERE s.DATAAREAID IN (${companyList})
          AND s.INVENTSITEID = 'SERVICE'
          AND s.INVENTLOCATIONID IN (${whList})
          AND (s.POSTEDQTY != 0 OR s.AVAILPHYSICAL != 0 OR s.ONORDER != 0)
        GROUP BY s.ITEMID
        HAVING SUM(s.POSTEDQTY) != 0 OR SUM(s.AVAILPHYSICAL) != 0 OR SUM(s.ONORDER) != 0
    `);
    return result.recordset;
}

// Get AX stock for a single item (service + main stores breakdown)
async function getAXItemStock(itemnum, location) {
    const mapping = AX_LOCATION_MAP[location];
    if (!mapping) return { service: [], mainStore: [], totals: null };

    const db = await getPool();
    const companyList = mapping.companies.map(c => `'${c}'`).join(',');
    const svcWhList = mapping.serviceWarehouses.map(w => `'${w}'`).join(',');
    const mainWhList = mapping.mainStores.map(w => `'${w}'`).join(',');

    const svcResult = await db.request()
        .input('itemnum', sql.NVarChar, itemnum)
        .query(`
            SELECT s.DATAAREAID AS company, s.INVENTLOCATIONID AS warehouse,
                   SUM(s.POSTEDQTY) AS postedQty, SUM(s.AVAILPHYSICAL) AS availPhysical,
                   SUM(s.RESERVPHYSICAL) AS reserved, SUM(s.ONORDER) AS onOrder
            FROM ${mapping.axDb}.dbo.INVENTSUM s
            WHERE s.ITEMID = @itemnum
              AND s.DATAAREAID IN (${companyList})
              AND s.INVENTSITEID = 'SERVICE'
              AND s.INVENTLOCATIONID IN (${svcWhList})
              AND (s.POSTEDQTY != 0 OR s.AVAILPHYSICAL != 0 OR s.ONORDER != 0)
            GROUP BY s.DATAAREAID, s.INVENTLOCATIONID
        `);

    const mainResult = await db.request()
        .input('itemnum', sql.NVarChar, itemnum)
        .query(`
            SELECT s.DATAAREAID AS company, s.INVENTLOCATIONID AS warehouse,
                   SUM(s.POSTEDQTY) AS postedQty, SUM(s.AVAILPHYSICAL) AS availPhysical,
                   SUM(s.ONORDER) AS onOrder
            FROM ${mapping.axDb}.dbo.INVENTSUM s
            WHERE s.ITEMID = @itemnum
              AND s.DATAAREAID IN (${companyList})
              AND s.INVENTSITEID = 'LOCAL_PART'
              AND s.INVENTLOCATIONID IN (${mainWhList})
              AND (s.POSTEDQTY != 0 OR s.AVAILPHYSICAL != 0 OR s.ONORDER != 0)
            GROUP BY s.DATAAREAID, s.INVENTLOCATIONID
        `);

    // Compute totals
    const svcRows = svcResult.recordset;
    const mainRows = mainResult.recordset;
    const totals = {
        svcPosted: svcRows.reduce((s, r) => s + (r.postedQty || 0), 0),
        svcAvailable: svcRows.reduce((s, r) => s + (r.availPhysical || 0), 0),
        svcReserved: svcRows.reduce((s, r) => s + (r.reserved || 0), 0),
        svcOnOrder: svcRows.reduce((s, r) => s + (r.onOrder || 0), 0),
        mainAvailable: mainRows.reduce((s, r) => s + (r.availPhysical || 0), 0),
        mainOnOrder: mainRows.reduce((s, r) => s + (r.onOrder || 0), 0),
    };
    totals.totalNetworkAvailable = totals.svcAvailable + totals.mainAvailable;

    return { service: svcRows, mainStore: mainRows, totals };
}

// Item search for autocomplete
async function searchItems(location, query) {
    const db = await getPool();
    const result = await db.request()
        .input('location', sql.NVarChar, location)
        .input('query', sql.NVarChar, `%${query}%`)
        .query(`
            SELECT DISTINCT TOP 20
                m.itemnum,
                i.description
            FROM matusetrans m
            JOIN item i ON m.itemnum = i.itemnum
            WHERE m.storeloc = @location
              AND m.issuetype = 'ISSUE'
              AND (m.itemnum LIKE @query OR i.description LIKE @query)
            ORDER BY m.itemnum
        `);
    return result.recordset;
}

module.exports = {
    getPool,
    closePool,
    getDashboardSummary,
    getTopDemandItems,
    getItemHistory,
    getStockoutAlerts,
    getABCAnalysis,
    getCurrentStock,
    searchItems,
    getAXStock,
    getAXItemStock,
    AX_LOCATION_MAP
};
