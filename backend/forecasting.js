/**
 * Demand Forecasting Engine
 * Pure JavaScript — no Python/ML dependencies
 *
 * Methods:
 *   - Simple Moving Average (SMA-3, SMA-6)
 *   - Weighted Moving Average (WMA-6)
 *   - Ensemble (average of all methods)
 *
 * Risk calculations:
 *   - Stockout risk (days remaining)
 *   - Reorder quantity recommendation
 */

/**
 * Simple Moving Average
 * @param {number[]} data - Historical demand values (chronological)
 * @param {number} window - Number of periods to average
 * @returns {number} Forecast for next period
 */
function sma(data, window) {
    if (data.length === 0) return 0;
    if (data.length < window) {
        return data.reduce((a, b) => a + b, 0) / data.length;
    }
    const slice = data.slice(-window);
    return slice.reduce((a, b) => a + b, 0) / window;
}

/**
 * Weighted Moving Average
 * More recent periods get higher weights
 * @param {number[]} data - Historical demand values (chronological)
 * @param {number} window - Number of periods
 * @returns {number} Weighted forecast for next period
 */
function wma(data, window) {
    if (data.length === 0) return 0;
    const effectiveWindow = Math.min(data.length, window);
    const slice = data.slice(-effectiveWindow);

    // Weights: 1, 2, 3, ..., n (most recent gets highest weight)
    const totalWeight = (effectiveWindow * (effectiveWindow + 1)) / 2;
    let weightedSum = 0;
    for (let i = 0; i < slice.length; i++) {
        weightedSum += slice[i] * (i + 1);
    }
    return weightedSum / totalWeight;
}

/**
 * Generate forecast for N future periods
 * @param {number[]} historicalData - Monthly demand values (chronological)
 * @param {number} periods - Number of future periods to forecast
 * @returns {object} Forecast results with all methods
 */
function generateForecast(historicalData, periods = 6) {
    const data = historicalData.filter(v => v != null);
    if (data.length === 0) {
        return {
            sma3: Array(periods).fill(0),
            sma6: Array(periods).fill(0),
            wma6: Array(periods).fill(0),
            ensemble: Array(periods).fill(0)
        };
    }

    const forecasts = { sma3: [], sma6: [], wma6: [], ensemble: [] };

    // Generate each forecast period iteratively
    const extendedSma3 = [...data];
    const extendedSma6 = [...data];
    const extendedWma6 = [...data];

    for (let i = 0; i < periods; i++) {
        const s3 = Math.round(sma(extendedSma3, 3) * 10) / 10;
        const s6 = Math.round(sma(extendedSma6, 6) * 10) / 10;
        const w6 = Math.round(wma(extendedWma6, 6) * 10) / 10;
        const ens = Math.round(((s3 + s6 + w6) / 3) * 10) / 10;

        forecasts.sma3.push(s3);
        forecasts.sma6.push(s6);
        forecasts.wma6.push(w6);
        forecasts.ensemble.push(ens);

        extendedSma3.push(s3);
        extendedSma6.push(s6);
        extendedWma6.push(w6);
    }

    return forecasts;
}

/**
 * Calculate stockout risk
 * @param {number} currentStock - Current inventory balance
 * @param {number} avgDailyDemand - Average daily demand
 * @returns {object} Risk assessment
 */
function calculateStockoutRisk(currentStock, avgDailyDemand) {
    if (avgDailyDemand <= 0) {
        return {
            daysRemaining: currentStock > 0 ? 9999 : 0,
            riskLevel: currentStock > 0 ? 'LOW' : 'NONE',
            color: '#10b981'
        };
    }

    const daysRemaining = Math.round(currentStock / avgDailyDemand);

    let riskLevel, color;
    if (currentStock === 0 || daysRemaining < 14) {
        riskLevel = 'CRITICAL';
        color = '#ef4444';
    } else if (daysRemaining < 30) {
        riskLevel = 'HIGH';
        color = '#f97316';
    } else if (daysRemaining < 60) {
        riskLevel = 'MEDIUM';
        color = '#eab308';
    } else {
        riskLevel = 'LOW';
        color = '#10b981';
    }

    return { daysRemaining, riskLevel, color };
}

/**
 * Calculate reorder recommendation
 * @param {number} currentStock - Current inventory balance
 * @param {number} avgMonthlyDemand - Average monthly demand (from forecast)
 * @param {number} targetDays - Target days of stock to maintain (default 60)
 * @param {number} minLevel - Maximo min level if set
 * @param {number} maxLevel - Maximo max level if set
 * @returns {object} Reorder recommendation
 */
function calculateReorderRecommendation(currentStock, avgMonthlyDemand, targetDays = 60, minLevel = 0, maxLevel = 0) {
    const avgDailyDemand = avgMonthlyDemand / 30;
    const targetStock = Math.ceil(avgDailyDemand * targetDays);
    const deficit = targetStock - currentStock;

    // Use Maximo max level if it's set and higher than our target
    const effectiveTarget = maxLevel > 0 ? Math.max(targetStock, maxLevel) : targetStock;
    const reorderQty = Math.max(0, effectiveTarget - currentStock);

    const risk = calculateStockoutRisk(currentStock, avgDailyDemand);

    let urgency, urgencyColor;
    if (risk.riskLevel === 'CRITICAL') {
        urgency = 'IMMEDIATE';
        urgencyColor = '#ef4444';
    } else if (risk.riskLevel === 'HIGH') {
        urgency = 'URGENT';
        urgencyColor = '#f97316';
    } else if (risk.riskLevel === 'MEDIUM') {
        urgency = 'SOON';
        urgencyColor = '#eab308';
    } else {
        urgency = 'ROUTINE';
        urgencyColor = '#10b981';
    }

    return {
        reorderQty: Math.ceil(reorderQty),
        targetStock: effectiveTarget,
        currentStock,
        daysRemaining: risk.daysRemaining,
        riskLevel: risk.riskLevel,
        urgency,
        urgencyColor,
        avgDailyDemand: Math.round(avgDailyDemand * 100) / 100,
        avgMonthlyDemand: Math.round(avgMonthlyDemand * 10) / 10
    };
}

/**
 * Process item history into forecast response
 * @param {object} itemData - From database.getItemHistory()
 * @returns {object} Complete forecast response for API
 */
function processItemForecast(itemData) {
    const { monthly, item } = itemData;

    if (!monthly || monthly.length === 0) {
        return {
            item,
            historical: [],
            forecast: { sma3: [], sma6: [], wma6: [], ensemble: [] },
            forecastPeriods: [],
            recommendation: null
        };
    }

    // Fill gaps in monthly data (months with 0 issuances)
    const filled = fillMonthlyGaps(monthly);
    const demands = filled.map(m => m.totalQty);

    // Generate 6-month forecast
    const forecast = generateForecast(demands, 6);

    // Generate future period labels
    const lastRecord = monthly[monthly.length - 1];
    const forecastPeriods = [];
    let yr = lastRecord.yr;
    let mo = lastRecord.mo;
    for (let i = 0; i < 6; i++) {
        mo++;
        if (mo > 12) { mo = 1; yr++; }
        forecastPeriods.push(`${yr}-${String(mo).padStart(2, '0')}`);
    }

    // Recommendation based on ensemble forecast average
    const ensembleAvg = forecast.ensemble.reduce((a, b) => a + b, 0) / forecast.ensemble.length;
    const recommendation = item
        ? calculateReorderRecommendation(
            item.currentStock || 0,
            ensembleAvg,
            60,
            item.minLevel || 0,
            item.maxLevel || 0
        )
        : null;

    return {
        item,
        historical: filled,
        forecast,
        forecastPeriods,
        recommendation
    };
}

/**
 * Fill gaps in monthly data so every month has an entry
 */
function fillMonthlyGaps(monthly) {
    if (monthly.length === 0) return [];

    const result = [];
    const first = monthly[0];
    const last = monthly[monthly.length - 1];

    // Build a map for quick lookup
    const map = {};
    for (const m of monthly) {
        map[m.period] = m;
    }

    let yr = first.yr;
    let mo = first.mo;

    while (yr < last.yr || (yr === last.yr && mo <= last.mo)) {
        const period = `${yr}-${String(mo).padStart(2, '0')}`;
        if (map[period]) {
            result.push(map[period]);
        } else {
            result.push({ yr, mo, period, transactionCount: 0, totalQty: 0 });
        }
        mo++;
        if (mo > 12) { mo = 1; yr++; }
    }

    return result;
}

module.exports = {
    sma,
    wma,
    generateForecast,
    calculateStockoutRisk,
    calculateReorderRecommendation,
    processItemForecast,
    fillMonthlyGaps
};
