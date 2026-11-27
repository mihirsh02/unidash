/**
 * The last line of the page: how much is being watched and whose product
 * this is. Quiet on purpose - nobody needs a copyright notice in their
 * eyeline all day - and brighter under the pointer.
 */
export default function PageFooter({ summary, network = false }) {
  const noun = network ? 'devices' : 'servers'

  return (
    <footer className="page-footer">
      <span className="page-footer-count">
        <span className="status-dot dot-up" />
        {summary.live} {summary.live === 1 ? noun.slice(0, -1) : noun} monitored
        {summary.archived > 0 ? ` · ${summary.archived} archived` : ''}
      </span>
      <span className="page-footer-credits">
        UniDash <span className="credit-version">VersionX</span>
        <span className="page-footer-sep">·</span>© {new Date().getFullYear()} Mihir Sharma, Crimson Interactive
      </span>
    </footer>
  )
}
