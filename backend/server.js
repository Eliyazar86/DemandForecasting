const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const db = require('./database');
const forecasting = require('./forecasting');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Serve static frontend
app.use(express.static(path.join(__dirname, '..')));

// Health check
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 1. Dashboard summary (with AX-corrected alert counts)
app.get('/api/dashboard-summary', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';

        const [summary, alerts, axStockList] = await Promise.all([
            db.getDashboardSummary(location),
            db.getStockoutAlerts(location),
            db.getAXStock(location)
        ]);

        // Build AX lookup
        const axMap = {};
        for (const ax of axStockList) {
            axMap[ax.itemnum] = ax;
        }

        // Recalculate alert counts using AX stock
        let criticalCount = 0, highCount = 0, mediumCount = 0;
        for (const alert of alerts) {
            const ax = axMap[alert.itemnum];
            const effectiveStock = ax != null ? ax.axAvailPhysical : alert.currentStock;
            const risk = forecasting.calculateStockoutRisk(effectiveStock, alert.avgDailyDemand);
            if (risk.riskLevel === 'CRITICAL') criticalCount++;
            else if (risk.riskLevel === 'HIGH') highCount++;
            else if (risk.riskLevel === 'MEDIUM') mediumCount++;
        }

        const avgTurnover = summary.activeItems > 0
            ? Math.round(summary.totalUnitsIssued12m / summary.activeItems)
            : 0;

        res.json({
            activeItems: summary.activeItems,
            itemsInStock: summary.itemsInStock,
            axItemsInStock: axStockList.filter(a => a.axAvailPhysical > 0).length,
            totalIssuances12m: summary.totalIssuances12m,
            totalUnitsIssued12m: summary.totalUnitsIssued12m,
            criticalAlerts: criticalCount,
            highAlerts: highCount,
            mediumAlerts: mediumCount,
            avgTurnover,
            location,
            dataSource: 'AX + Maximo'
        });
    } catch (error) {
        console.error('Dashboard summary error:', error.message);
        res.status(500).json({ error: 'Failed to fetch dashboard summary' });
    }
});

// 2. Top demand items (enriched with AX stock)
app.get('/api/top-demand-items', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';
        const months = parseInt(req.query.months) || 12;
        const limit = parseInt(req.query.limit) || 20;

        const [items, axStockList] = await Promise.all([
            db.getTopDemandItems(location, months, limit),
            db.getAXStock(location)
        ]);

        // Build AX lookup map
        const axMap = {};
        for (const ax of axStockList) {
            axMap[ax.itemnum] = ax;
        }

        // Enrich with AX stock and recalculate risk using AX data
        const enriched = items.map(item => {
            const ax = axMap[item.itemnum];
            const axAvail = ax ? ax.axAvailPhysical : null;
            const axPosted = ax ? ax.axPostedQty : null;
            const axOnOrder = ax ? ax.axOnOrder : null;

            // Use AX available as primary stock if available
            const effectiveStock = axAvail != null ? axAvail : item.currentStock;
            const avgDailyDemand = item.avgMonthlyDemand / 30;
            const risk = forecasting.calculateStockoutRisk(effectiveStock, avgDailyDemand);
            const daysLeft = avgDailyDemand > 0 ? Math.round(effectiveStock / avgDailyDemand) : (effectiveStock > 0 ? 9999 : 0);

            return {
                ...item,
                axAvailPhysical: axAvail,
                axPostedQty: axPosted,
                axOnOrder: axOnOrder,
                effectiveStock,
                daysOfStockRemaining: daysLeft,
                riskLevel: risk.riskLevel,
                riskColor: risk.color
            };
        });

        res.json(enriched);
    } catch (error) {
        console.error('Top demand items error:', error.message);
        res.status(500).json({ error: 'Failed to fetch top demand items' });
    }
});

// 3. Item history + forecast (with AX stock breakdown)
app.get('/api/item-history/:itemnum', async (req, res) => {
    try {
        const itemnum = req.params.itemnum.toUpperCase();
        const location = req.query.location || 'SERVICE-P6SWS';
        const months = parseInt(req.query.months) || 24;

        const [itemData, axItemStock] = await Promise.all([
            db.getItemHistory(itemnum, location, months),
            db.getAXItemStock(itemnum, location)
        ]);

        const result = forecasting.processItemForecast(itemData);

        // Override stock with AX data for more accurate forecasting
        if (axItemStock.totals && result.item) {
            result.item.axAvailPhysical = axItemStock.totals.svcAvailable;
            result.item.axPostedQty = axItemStock.totals.svcPosted;
            result.item.axReserved = axItemStock.totals.svcReserved;
            result.item.axOnOrder = axItemStock.totals.svcOnOrder;
            result.item.axMainStoreAvailable = axItemStock.totals.mainAvailable;
            result.item.axTotalNetworkAvailable = axItemStock.totals.totalNetworkAvailable;
        }
        result.axBreakdown = axItemStock;

        // Recalculate recommendation with AX stock
        if (result.recommendation && axItemStock.totals) {
            const axStock = axItemStock.totals.svcAvailable;
            result.recommendation = forecasting.calculateReorderRecommendation(
                axStock,
                result.recommendation.avgMonthlyDemand,
                60,
                result.item?.minLevel || 0,
                result.item?.maxLevel || 0
            );
            result.recommendation.axMainStoreAvailable = axItemStock.totals.mainAvailable;
        }

        res.json(result);
    } catch (error) {
        console.error('Item history error:', error.message);
        res.status(500).json({ error: 'Failed to fetch item history' });
    }
});

// 4. Stockout alerts (recalculated using AX stock)
app.get('/api/stockout-alerts', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';

        const [alerts, axStockList] = await Promise.all([
            db.getStockoutAlerts(location),
            db.getAXStock(location)
        ]);

        // Build AX lookup
        const axMap = {};
        for (const ax of axStockList) {
            axMap[ax.itemnum] = ax;
        }

        // Recalculate risk using AX stock
        const enriched = alerts.map(alert => {
            const ax = axMap[alert.itemnum];
            const axAvail = ax ? ax.axAvailPhysical : null;
            const effectiveStock = axAvail != null ? axAvail : alert.currentStock;

            const risk = forecasting.calculateStockoutRisk(effectiveStock, alert.avgDailyDemand);
            const reorder = forecasting.calculateReorderRecommendation(
                effectiveStock,
                alert.avgMonthlyDemand,
                60,
                alert.minLevel,
                alert.maxLevel
            );

            return {
                ...alert,
                maximoStock: alert.currentStock,
                axAvailPhysical: axAvail,
                axPostedQty: ax ? ax.axPostedQty : null,
                axOnOrder: ax ? ax.axOnOrder : null,
                currentStock: effectiveStock,
                daysRemaining: risk.daysRemaining,
                riskLevel: risk.riskLevel,
                reorderQty: reorder.reorderQty,
                urgency: reorder.urgency
            };
        });

        // Re-filter: only items still at risk with AX data
        const filtered = enriched.filter(a =>
            a.riskLevel === 'CRITICAL' || a.riskLevel === 'HIGH' || a.riskLevel === 'MEDIUM'
        );

        // Re-sort by risk
        filtered.sort((a, b) => {
            const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };
            if (order[a.riskLevel] !== order[b.riskLevel]) return order[a.riskLevel] - order[b.riskLevel];
            return b.avgDailyDemand - a.avgDailyDemand;
        });

        res.json(filtered);
    } catch (error) {
        console.error('Stockout alerts error:', error.message);
        res.status(500).json({ error: 'Failed to fetch stockout alerts' });
    }
});

// 5. ABC analysis
app.get('/api/abc-analysis', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';
        const months = parseInt(req.query.months) || 12;
        const items = await db.getABCAnalysis(location, months);

        // Compute summary counts
        const aItems = items.filter(i => i.category === 'A');
        const bItems = items.filter(i => i.category === 'B');
        const cItems = items.filter(i => i.category === 'C');

        const totalValue = items.reduce((sum, i) => sum + (i.totalValue || 0), 0);

        res.json({
            summary: {
                A: { count: aItems.length, value: aItems.reduce((s, i) => s + (i.totalValue || 0), 0), pctItems: items.length > 0 ? Math.round(aItems.length * 100 / items.length) : 0 },
                B: { count: bItems.length, value: bItems.reduce((s, i) => s + (i.totalValue || 0), 0), pctItems: items.length > 0 ? Math.round(bItems.length * 100 / items.length) : 0 },
                C: { count: cItems.length, value: cItems.reduce((s, i) => s + (i.totalValue || 0), 0), pctItems: items.length > 0 ? Math.round(cItems.length * 100 / items.length) : 0 }
            },
            totalValue: Math.round(totalValue * 100) / 100,
            totalItems: items.length,
            items
        });
    } catch (error) {
        console.error('ABC analysis error:', error.message);
        res.status(500).json({ error: 'Failed to fetch ABC analysis' });
    }
});

// 6. Current stock
app.get('/api/current-stock', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';
        const stock = await db.getCurrentStock(location);
        res.json(stock);
    } catch (error) {
        console.error('Current stock error:', error.message);
        res.status(500).json({ error: 'Failed to fetch current stock' });
    }
});

// Item search (for autocomplete)
app.get('/api/search-items', async (req, res) => {
    try {
        const location = req.query.location || 'SERVICE-P6SWS';
        const query = req.query.q || '';
        if (query.length < 2) {
            return res.json([]);
        }
        const items = await db.searchItems(location, query);
        res.json(items);
    } catch (error) {
        console.error('Search items error:', error.message);
        res.status(500).json({ error: 'Failed to search items' });
    }
});

// 7. AX stock for a specific item (detailed breakdown)
app.get('/api/ax-stock/:itemnum', async (req, res) => {
    try {
        const itemnum = req.params.itemnum.toUpperCase();
        const location = req.query.location || 'SERVICE-P6SWS';
        const axData = await db.getAXItemStock(itemnum, location);
        res.json(axData);
    } catch (error) {
        console.error('AX stock error:', error.message);
        res.status(500).json({ error: 'Failed to fetch AX stock data' });
    }
});

// Initialize DB connection and start server
async function start() {
    try {
        await db.getPool();
        console.log('Database connection established');

        app.listen(PORT, () => {
            console.log(`Demand Forecasting API running on http://localhost:${PORT}`);
            console.log(`Dashboard: http://localhost:${PORT}/demand-forecasting.html`);
        });
    } catch (error) {
        console.error('Failed to start server:', error.message);
        process.exit(1);
    }
}

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await db.closePool();
    process.exit(0);
});

start();
