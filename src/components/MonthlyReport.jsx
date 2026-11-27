import { useState } from 'react'
import { previousMonth, thisMonth } from '../lib/availability'
import ExportButton from './ExportButton'

const LABELS = { idle: 'Monthly report', busy: 'Building…', done: 'Saved', failed: 'Export failed' }

/**
 * "Monthly report" on the Availability view: a month to pick - the previous
 * one unless somebody picks another - and a button that downloads it as an
 * Excel workbook, a summary sheet and a sheet per domain (or, on the network
 * side, per kind of device). See lib/workbook/monthlyReport.js.
 *
 * The figures are the API's (GET /api/reports/monthly): the calendar month
 * in the server's zone, narrowed to what this account may see - the same
 * month the 1st's Cliq card reports. This month may be picked too; it is
 * reported so far, and the workbook says so.
 *
 * The workbook code arrives on the first press, as the fleet export's does.
 */
export default function MonthlyReport() {
  const [month, setMonth] = useState(() => previousMonth())
  return (
    <div className="availability-monthly">
      <label className="control">
        <span className="control-label">Month</span>
        <input
          type="month"
          name="report-month"
          value={month}
          min="2020-01"
          max={thisMonth()}
          // A cleared field asks about the default again rather than nothing.
          onChange={(e) => setMonth(e.target.value || previousMonth())}
          aria-label="Month of the report"
        />
      </label>
      <ExportButton
        labels={LABELS}
        revokeMs={1000}
        command="monthly-report"
        title={`Download ${month} as an Excel workbook: the month's availability for the fleet, per domain and per machine, with downtime and outages`}
        build={async (signal) => {
          const { buildMonthlyWorkbook } = await import('../lib/workbook.js')
          return buildMonthlyWorkbook(month, { signal })
        }}
      />
    </div>
  )
}
