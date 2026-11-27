import { RouterIcon, ServerIcon } from './Icons'

const OPTIONS = [
  { id: 'servers', label: 'Servers', Icon: ServerIcon },
  { id: 'network', label: 'Network', Icon: RouterIcon },
]

/**
 * The two sides of the dashboard, in the top bar: Servers | Network.
 *
 * Both are named, so it is always plain which side the page is on and what
 * the other one is; on the network side the pressed half takes the network
 * devices' violet, the colour their icon already has on the cards. Two
 * pressed-state buttons in a group rather than a radio group, because each is
 * an action - it moves the page - and the one already pressed does nothing.
 *
 * Only drawn for an account that has both sides (hooks/useSide.js).
 *
 * @param side      'servers' | 'network', the side on screen
 * @param onSwitch  (side) => void
 */
export default function SideSwitch({ side, onSwitch }) {
  return (
    <div className={`side-switch side-switch--${side}`} role="group" aria-label="Dashboard side">
      {OPTIONS.map(({ id, label, Icon }) => {
        const on = side === id
        return (
          <button
            key={id}
            type="button"
            className={`side-switch-opt${on ? ' is-on' : ''}`}
            aria-pressed={on}
            title={on ? `On the ${label.toLowerCase()} side` : `Switch to the ${label.toLowerCase()} side (g ${id[0]})`}
            onClick={() => {
              if (!on) onSwitch(id)
            }}
          >
            <Icon aria-hidden="true" />
            <span>{label}</span>
          </button>
        )
      })}
    </div>
  )
}
