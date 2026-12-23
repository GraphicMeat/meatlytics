'use strict';

// Cohort by landing date. A payment made later still belongs to the visit
// that earned it. Rank pages before filtering tags so that navigating to a
// different version cannot create a second landing for the same session.
function acquisition(db, { siteId, from, to, tag, currency }) {
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT session_id, visitor, tag, utm_source, ref_domain, utm_campaign, utm_medium,
        ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ts, id) AS position
      FROM events
      WHERE site_id=@siteId AND type='pageview' AND ts>=@start AND ts<@end
    ), landings AS (
      SELECT session_id, visitor,
        COALESCE(NULLIF(TRIM(utm_source), ''), NULLIF(ref_domain, ''),
          CASE WHEN TRIM(utm_campaign)<>'' OR TRIM(utm_medium)<>''
            THEN 'Unknown source' ELSE 'Direct' END) AS source
      FROM ranked
      WHERE position=1 AND (@tag IS NULL OR (@tag='none' AND tag IS NULL) OR tag=@tag)
    )
    SELECT l.source, COUNT(DISTINCT l.visitor) AS visitors,
      COUNT(DISTINCT CASE WHEN s.order_hash IS NOT NULL THEN l.visitor END) AS paidVisitors,
      COUNT(s.order_hash) AS orders, COALESCE(SUM(s.amount_minor), 0) AS revenueMinor
    FROM landings l
    LEFT JOIN sales s ON s.site_id=@siteId AND s.session_id=l.session_id AND s.currency=@currency
    GROUP BY l.source
    ORDER BY revenueMinor DESC, visitors DESC, l.source
  `).all({
    siteId, currency, tag: tag || null,
    start: Date.parse(from + 'T00:00:00Z'),
    end: Date.parse(to + 'T00:00:00Z') + 86400000,
  });
  return rows.map(row => ({
    ...row,
    conversionRate: row.paidVisitors / row.visitors,
    revenuePerVisitorMinor: row.revenueMinor / row.visitors,
  }));
}

module.exports = { acquisition };
