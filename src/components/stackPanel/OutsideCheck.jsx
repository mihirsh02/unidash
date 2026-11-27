import { ago } from './format'
import { Row, Service } from './Service'

/** A watcher announces every five minutes; OutsideWatcherSilent's limit is ten. */
const WATCHER_QUIET_SECONDS = 600

/**
 * The machines that would tell Cliq if all of this were down - the one
 * outage nothing else on the tab can report while it lasts
 * (agents/README.md, "The outside check"). Heard every five minutes when
 * well; OutsideWatcherSilent fires past ten.
 */
export default function OutsideCheck({ watchers, now }) {
  return (
    <Service
      name="Outside check"
      up={watchers.length > 0}
      version={null}
      showState={false}
      note="None configured. Nothing reports UniDash itself being down while it is; give one always-on machine's agent a Cliq webhook to watch it from outside."
    >
      {watchers.map((w) => (
        <Row
          key={w.id || w.name}
          label={w.name}
          value={`heard ${ago(w.seen, now)}`}
          tone={now - w.seen > WATCHER_QUIET_SECONDS ? 'warn' : 'ok'}
        />
      ))}
    </Service>
  )
}
