// Inline SVG icon set (no external icon dependency).
// All icons use currentColor so they inherit the surrounding text colour.

const base = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  width: '1em',
  height: '1em',
  viewBox: '0 0 24 24',
  'aria-hidden': true,
}

export function ActivityIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M3 12h3l3-7 4 14 3-7h5" />
    </svg>
  )
}

export function GaugeIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M12 21a9 9 0 1 1 9-9" />
      <path d="M12 12l5-3" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function MemoryIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="4" y="6" width="16" height="12" rx="2" />
      <path d="M8 6v12M12 6v12M16 6v12M4 10h4M4 14h4M16 10h4M16 14h4" />
    </svg>
  )
}

export function DiskIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M4 14h16" />
    </svg>
  )
}

export function PulseIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M4 12h4l2 6 4-14 2 8h4" />
    </svg>
  )
}

export function ClockIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </svg>
  )
}

export function RefreshIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 4v4h-4" />
    </svg>
  )
}

/**
 * The password eye. One drawing for both states, so the change between them
 * can be animated (signin.css): the eye blinks, the pupil narrows, and the
 * slash draws itself across when `open` - the password is showing - and
 * wipes away when it is hidden again.
 */
export function EyeIcon({ open, ...props }) {
  return (
    <svg {...base} {...props} className={`eye${open ? ' eye--open' : ''}`}>
      {/* Drawn after Edge's own reveal glyph (Windows' Fluent eye): an open
          arc over a round pupil, no lower lid, in a thin stroke. */}
      <g className="eye-ball" strokeWidth="1.5">
        <path d="M3 13.5a9.5 9.5 0 0 1 18 0" />
        <circle className="eye-pupil" cx="12" cy="14" r="3.5" />
      </g>
      <path className="eye-slash" d="M4 4l16 16" strokeWidth="1.5" pathLength="1" />
    </svg>
  )
}

export function QueryIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </svg>
  )
}

export function ServerIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="4" y="4" width="16" height="6" rx="1.5" />
      <rect x="4" y="14" width="16" height="6" rx="1.5" />
      <path d="M8 7h.01M8 17h.01" />
    </svg>
  )
}

export function BoltIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M13 2L4 14h6l-1 8 9-12h-6z" />
    </svg>
  )
}

export function ChevronIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  )
}

export function XIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  )
}

export function GridIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  )
}

export function PlusIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

/** A database: the stacked cylinder. */
export function DatabaseIcon(props) {
  return (
    <svg {...base} {...props}>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
      <path d="M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
    </svg>
  )
}

export function SearchIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

/** A key: the enrolment codes an agent installer is handed. */
export function KeyIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="8" cy="15" r="4" />
      <path d="m10.8 12.2 8.2-8.2M16 7l2.5 2.5M13.5 9.5 15.5 11.5" />
    </svg>
  )
}

/** Three dots stacked: "more actions", the kebab. */
export function MoreIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="12" cy="5.5" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="18.5" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function SlidersIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  )
}

export function PinIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" />
    </svg>
  )
}

export function TrashIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M4 7h16M10 11v6M14 11v6" />
      <path d="M6 7l1 13h10l1-13M9 7V4h6v3" />
    </svg>
  )
}

export function WindowsIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M3 6.5 10.5 5v6.5H3zM12.5 4.6 21 3v8.5h-8.5zM3 12.5h7.5V19L3 17.5zM12.5 12.5H21V21l-8.5-1.6z" />
    </svg>
  )
}

export function LinuxIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M9 4.5a3 3 0 0 1 6 0v3.2c0 1 .4 1.7 1.1 2.6 1.3 1.6 2.4 3.3 2.4 5.2 0 3-2.9 5-6.5 5s-6.5-2-6.5-5c0-1.9 1.1-3.6 2.4-5.2C8.6 9.4 9 8.7 9 7.7z" />
      <path d="M10.5 6.2h.01M13.5 6.2h.01" />
    </svg>
  )
}

// A WSL distribution has two parents, so its mark carries both: half the
// Windows panes and the Linux penguin, side by side. The two halves are
// classed separately so a stylesheet can tint each in its own colour - the
// only icon here that is not a single hue.
export function WslIcon(props) {
  return (
    <svg {...base} {...props}>
      <path className="mark-panes" d="M3 7.6 8.6 6.4v5.2H3zM3 12.6h5.6v5.2L3 16.6z" />
      <path
        className="mark-penguin"
        d="M14.2 7.4a2.3 2.3 0 0 1 4.6 0v2.4c0 .8.3 1.3.9 2 1 1.2 1.8 2.5 1.8 3.9 0 2.3-2.2 3.8-5 3.8s-5-1.5-5-3.8c0-1.4.8-2.7 1.8-3.9.6-.7.9-1.2.9-2z"
      />
    </svg>
  )
}

// A virtual machine on a hypervisor someone runs themselves (Hyper-V, VMware,
// KVM...): a machine drawn inside a machine - a small box set in a screen's
// frame. Deliberately no vendor's logo; the tooltip names the hypervisor.
export function VmIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="3.5" width="18" height="13" rx="2" />
      <rect x="7.5" y="7" width="9" height="6" rx="1" />
      <path d="M9 20.5h6M12 16.5v4" />
    </svg>
  )
}

// The same framed box with the guest's OS drawn in the screen: the Windows
// panes, or the Linux penguin (LinuxIcon's path, scaled into the frame).
export function VmWindowsIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="3.5" width="18" height="13" rx="2" />
      <path d="M8 7.4 11.4 6.9v2.8H8zM12.6 6.7 16 6.2v3.5h-3.4zM8 10.7h3.4v2.8L8 13zM12.6 10.7H16v3.5l-3.4-.5z" />
      <path d="M9 20.5h6M12 16.5v4" />
    </svg>
  )
}

export function VmLinuxIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="3.5" width="18" height="13" rx="2" />
      <path
        transform="translate(7.2 5.6) scale(.4)"
        vectorEffect="non-scaling-stroke"
        d="M9 4.5a3 3 0 0 1 6 0v3.2c0 1 .4 1.7 1.1 2.6 1.3 1.6 2.4 3.3 2.4 5.2 0 3-2.9 5-6.5 5s-6.5-2-6.5-5c0-1.9 1.1-3.6 2.4-5.2C8.6 9.4 9 8.7 9 7.7z"
      />
      <path d="M9 20.5h6M12 16.5v4" />
    </svg>
  )
}

// A virtual machine rented from a cloud (EC2, Azure, Compute Engine...): the
// generic cloud, for the same reason the VM mark is not a vendor's.
export function CloudIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M7.5 18.5h9.8a4.2 4.2 0 0 0 .5-8.37A6 6 0 0 0 6.2 9.4a4.6 4.6 0 0 0 1.3 9.1z" />
    </svg>
  )
}

export function RouterIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="2.5" y="13" width="19" height="7" rx="2" />
      <path d="M6 16.5h.01M9.5 16.5h.01M12 4v5M8.5 6.5 12 9l3.5-2.5" />
    </svg>
  )
}

/* One mark per network device type (lib/deviceTypes.js), drawn by
   DeviceTypeIcon; the router is RouterIcon above. Shapes rather than
   vendors' products, so any make of the thing reads as the thing. */

// A flat box with a row of ports.
export function SwitchIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="2.5" y="8" width="19" height="8" rx="2" />
      <path d="M6 12h.01M9 12h.01M12 12h.01M15 12h.01M18 12h.01" />
    </svg>
  )
}

// A wall of bricks.
export function FirewallIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="5" width="18" height="14" rx="1.5" />
      <path d="M3 9.7h18M3 14.3h18M9 5v4.7M15 5v4.7M6 9.7v4.6M12 9.7v4.6M18 9.7v4.6M9 14.3V19M15 14.3V19" />
    </svg>
  )
}

// Two drives in a box.
export function NasIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="4" y="3.5" width="16" height="7.5" rx="1.5" />
      <rect x="4" y="13" width="16" height="7.5" rx="1.5" />
      <path d="M7.5 7.25h.01M7.5 16.75h.01M12 7.25h4.5M12 16.75h4.5" />
    </svg>
  )
}

// A mast sending out waves.
export function WapIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M8.5 10.5a5 5 0 0 1 7 0M5.3 7.3a9.5 9.5 0 0 1 13.4 0" />
      <circle cx="12" cy="13.5" r="1.3" fill="currentColor" stroke="none" />
      <path d="M12 14.8V20M8.5 20h7" />
    </svg>
  )
}

// A card with its contacts along the edge and a port on its face.
export function NicIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="5" width="18" height="11" rx="1.5" />
      <rect x="13.5" y="8" width="4.5" height="4.5" rx="0.5" />
      <path d="M6.5 16v3M9.5 16v3M12.5 16v3M6.5 8.5h4" />
    </svg>
  )
}

// A battery with a bolt through it.
export function UpsIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="2.5" y="7" width="17" height="10" rx="2" />
      <path d="M21.5 10.5v3M11.8 8.8 9.3 12.4h3.2l-2.3 3.4" />
    </svg>
  )
}

// A power strip standing on end.
export function PduIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="7.5" y="2.5" width="9" height="19" rx="2" />
      <circle cx="12" cy="7" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="12" cy="17" r="1.4" />
    </svg>
  )
}

// A thermometer and a drop: temperature and humidity.
export function SensorIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M11 13.8V5a2 2 0 1 0-4 0v8.8a4 4 0 1 0 4 0Z" />
      <path d="M9 9.5v6" />
      <path d="M17.5 9s-3 3.3-3 5.4a3 3 0 0 0 6 0c0-2.1-3-5.4-3-5.4Z" />
    </svg>
  )
}

export function BackIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M15 19l-7-7 7-7" />
    </svg>
  )
}

/** Domains — a label you attach to a thing, which is what a domain is. */
export function PenIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3z" />
      <path d="M14.5 6.5l3 3" />
    </svg>
  )
}

export function TagIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" />
      <circle cx="7.5" cy="7.5" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** A clock running backwards: readings from before a host went quiet. */
export function HistoryIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <path d="M3 4v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

export function ThermometerIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M14 14.8V5a2 2 0 1 0-4 0v9.8a4 4 0 1 0 4 0Z" />
      <path d="M12 10v7" />
    </svg>
  )
}

/* Each overview panel gets an icon of its own, so a glance at the shape says
   which panel it is before the title is read. */

// A bell: what has actually fired and been dispatched.
export function BellIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  )
}

// Concentric rings: the scrape targets Prometheus aims at.
export function TargetIcon(props) {
  return (
    <svg {...base} {...props}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1" />
    </svg>
  )
}

// A chip: what the machine is made of.
export function ChipIcon(props) {
  return (
    <svg {...base} {...props}>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.5" />
      <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
    </svg>
  )
}

// An arrow into a tray: save this as a file.
export function DownloadIcon(props) {
  return (
    <svg {...base} {...props}>
      <path d="M12 4v11" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 19h16" />
    </svg>
  )
}
