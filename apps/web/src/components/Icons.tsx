// Inline SVG icon set. No icon library: the CSP (`default-src 'self'`) forbids
// remote assets, and an npm icon pack would bloat a bundle whose whole point
// is to be small. Icons sit on a 24×24 grid with a 1.75 stroke, round caps,
// and round joins, and inherit `currentColor` so they tone with the text
// around them. The geometry follows a thin product-line language: even
// optical weight, generous inner padding, and simple silhouettes.

type IconProps = { className?: string };

function Svg({ className, children }: IconProps & { children: React.ReactNode }): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      overflow="visible"
      className={className ?? "h-4 w-4"}
    >
      {children}
    </svg>
  );
}

export function PlusIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function ImageIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <circle cx="9" cy="10" r="1.35" />
      <path d="m20.5 15.2-4.1-4.1L7.2 19" />
    </Svg>
  );
}

export function RefreshIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M20 12a8 8 0 1 1-2.15-5.45" />
      <path d="M20 4.6V9h-4.4" />
    </Svg>
  );
}

export function BranchIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="7" cy="6.2" r="2.1" />
      <circle cx="7" cy="17.8" r="2.1" />
      <circle cx="17" cy="12" r="2.1" />
      <path d="M7 8.3v7.4" />
      <path d="M9 6.8c2.8 1.1 5 2.6 6.1 3.6" />
    </Svg>
  );
}

export function UndoIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      {/* Left-pointing hook: the usual undo mark. A closed ring reads as
          refresh, so the shaft turns back instead of circling. */}
      <path d="M9 13.5 4.5 9 9 4.5" />
      <path d="M4.5 9h9.2a5.3 5.3 0 0 1 5.3 5.3 5.3 5.3 0 0 1-5.3 5.3H10" />
    </Svg>
  );
}

export function RedoIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M15 13.5 19.5 9 15 4.5" />
      <path d="M19.5 9H10.3a5.3 5.3 0 0 0-5.3 5.3 5.3 5.3 0 0 0 5.3 5.3H14" />
    </Svg>
  );
}

export function ForkIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      {/* One stem splits into two outgoing arrows, so the action reads as
          branching a conversation rather than a version-control graph. */}
      <path d="M12 20v-6.2" />
      <path d="M12 13.8 6.2 8" />
      <path d="M12 13.8 17.8 8" />
      <path d="M6.2 11.4V8h3.4" />
      <path d="M17.8 11.4V8h-3.4" />
    </Svg>
  );
}

export function SendIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 19V6.2" />
      <path d="m6.6 11.4 5.4-5.4 5.4 5.4" />
    </Svg>
  );
}

export function StopIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function FolderIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M3.6 8A2 2 0 0 1 5.6 6h3.1l1.7 1.8H18.4A2 2 0 0 1 20.4 9.8v7.6a2 2 0 0 1-2 2H5.6a2 2 0 0 1-2-2V8Z" />
    </Svg>
  );
}

export function FileIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M7.2 3.6h6.1L18.6 9v10.2a1.6 1.6 0 0 1-1.6 1.6H7.2a1.6 1.6 0 0 1-1.6-1.6V5.2a1.6 1.6 0 0 1 1.6-1.6Z" />
      <path d="M13.3 3.6V8a1.1 1.1 0 0 0 1.1 1.1h4.2" />
    </Svg>
  );
}

export function ChevronIcon({ open, ...p }: IconProps & { open: boolean }): React.ReactElement {
  return <Svg {...p}>{open ? <path d="M6.5 9.5 12 15l5.5-5.5" /> : <path d="M9.5 6.5 15 12l-5.5 5.5" />}</Svg>;
}

export function CheckIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M5 12.4 9.6 17 19 7.2" />
    </Svg>
  );
}

export function XIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M6.6 6.6 17.4 17.4M17.4 6.6 6.6 17.4" />
    </Svg>
  );
}

export function TrashIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7M10.2 10.5v5.5M13.8 10.5v5.5" />
    </Svg>
  );
}

export function AlertIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 3.8 21.2 19.6H2.8L12 3.8Z" />
      <path d="M12 9.4v4.3" />
      <circle cx="12" cy="16.5" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function SearchIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="11" cy="11" r="6.1" />
      <path d="m15.8 15.8 4.4 4.4" />
    </Svg>
  );
}

export function TerminalIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" />
      <path d="m7.4 9.4 3.1 2.6-3.1 2.6M12.6 15.2h4.4" />
    </Svg>
  );
}

export function GitIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="7" cy="6.2" r="2.1" />
      <circle cx="7" cy="17.8" r="2.1" />
      <circle cx="17" cy="12" r="2.1" />
      <path d="M7 8.3v7.4" />
      <path d="M9 6.8c2.8 1.1 5 2.6 6.1 3.6" />
    </Svg>
  );
}

export function SaveIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M5.2 4.4h10.2L18.8 7.8V19a1.4 1.4 0 0 1-1.4 1.4H5.2A1.4 1.4 0 0 1 3.8 19V5.8A1.4 1.4 0 0 1 5.2 4.4Z" />
      <path d="M8 4.4v4.2h6.4V4.4M8 20.4v-5.2h8v5.2" />
    </Svg>
  );
}

export function ClockIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.6V12l3.3 2.1" />
    </Svg>
  );
}

export function SparkIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 3.2 13.7 9.1 19.6 10.8 13.7 12.5 12 18.4 10.3 12.5 4.4 10.8 10.3 9.1 12 3.2Z" />
      <path d="M18.4 15.6 19.1 17.6 21.1 18.3 19.1 19 18.4 21 17.7 19 15.7 18.3 17.7 17.6Z" />
    </Svg>
  );
}

export function SunIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M12 3.2v1.7M12 19.1v1.7M3.2 12h1.7M19.1 12h1.7M5.7 5.7l1.2 1.2M17.1 17.1l1.2 1.2M5.7 18.3l1.2-1.2M17.1 6.9l1.2-1.2" />
    </Svg>
  );
}

export function MoonIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M19.4 14.1A7.5 7.5 0 0 1 9.9 4.6 7.5 7.5 0 1 0 19.4 14.1Z" />
    </Svg>
  );
}

export function BookIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M4.2 5.6c2.5-.8 4.9-.5 7.8 1.2v12.1c-2.9-1.7-5.3-2-7.8-1.2V5.6Z" />
      <path d="M19.8 5.6c-2.5-.8-4.9-.5-7.8 1.2v12.1c2.9-1.7 5.3-2 7.8-1.2V5.6Z" />
    </Svg>
  );
}

export function PencilIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M14.1 5.1 18.9 9.9 9.1 19.7H4.3v-4.8Z" />
      <path d="m12.5 6.7 4.8 4.8" />
    </Svg>
  );
}

export function FilePlusIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M7.2 3.6h6.1L18.6 9v10.2a1.6 1.6 0 0 1-1.6 1.6H7.2a1.6 1.6 0 0 1-1.6-1.6V5.2a1.6 1.6 0 0 1 1.6-1.6Z" />
      <path d="M13.3 3.6V8a1.1 1.1 0 0 0 1.1 1.1h4.2" />
      <path d="M12 12.2v5M9.5 14.7h5" />
    </Svg>
  );
}

export function GlobeIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="8" />
      <path d="M4 12h16" />
      <path d="M12 4c2.2 2.2 3.3 4.8 3.3 8s-1.1 5.8-3.3 8c-2.2-2.2-3.3-4.8-3.3-8S9.8 6.2 12 4Z" />
    </Svg>
  );
}

export function UsersIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="9.2" cy="8.4" r="2.7" />
      <path d="M4 18.6c.6-2.7 2.6-4.3 5.2-4.3s4.6 1.6 5.2 4.3" />
      <circle cx="16.5" cy="9.1" r="2.15" />
      <path d="M15.4 14.4c1.8.5 3.1 1.8 3.6 4.2" />
    </Svg>
  );
}

export function BrainIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 5.2A2.6 2.6 0 0 0 7.5 6.7 2.8 2.8 0 0 0 5.2 10.4a2.9 2.9 0 0 0 .6 4.7A2.6 2.6 0 0 0 9.6 17.4 2.3 2.3 0 0 0 12 18.6V5.2Z" />
      <path d="M12 5.2a2.6 2.6 0 0 1 4.5 1.5 2.8 2.8 0 0 1 2.3 3.7 2.9 2.9 0 0 1-.6 4.7 2.6 2.6 0 0 1-3.8 2.3A2.3 2.3 0 0 1 12 18.6" />
    </Svg>
  );
}

export function BotIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="5" y="8.2" width="14" height="10.4" rx="3" />
      <path d="M12 8.2V5.6" />
      <circle cx="12" cy="4.5" r="1.05" />
      <circle cx="9.3" cy="13.1" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="13.1" r="0.85" fill="currentColor" stroke="none" />
      <path d="M9.6 16.2h4.8" />
    </Svg>
  );
}

export function SignalIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="1.35" fill="currentColor" stroke="none" />
      <path d="M8.3 8.3a5.2 5.2 0 0 0 0 7.4" />
      <path d="M15.7 8.3a5.2 5.2 0 0 1 0 7.4" />
      <path d="M5.5 5.5a9.1 9.1 0 0 0 0 13" />
      <path d="M18.5 5.5a9.1 9.1 0 0 1 0 13" />
    </Svg>
  );
}

export function ListIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M9 7h11M9 12h11M9 17h11" />
      <circle cx="5" cy="7" r="1" fill="currentColor" stroke="none" />
      <circle cx="5" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="5" cy="17" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function QuestionIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="8" />
      <path d="M9.5 9.6a2.6 2.6 0 1 1 3.6 2.4c-.7.3-1.1.9-1.1 1.6v.5" />
      <circle cx="12" cy="16.7" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function ShieldIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M12 3.3 19.2 6.1v5.1c0 4.3-2.9 7.6-7.2 9.2-4.3-1.6-7.2-4.9-7.2-9.2V6.1L12 3.3Z" />
    </Svg>
  );
}

export function CopyIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="8.2" y="8.2" width="11.4" height="11.4" rx="2" />
      <path d="M15.8 8.2V6.3A2 2 0 0 0 13.8 4.3H6.3A2 2 0 0 0 4.3 6.3v7.5A2 2 0 0 0 6.3 15.8H8.2" />
    </Svg>
  );
}

export function SidebarIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" />
      <path d="M9.2 4.6v14.8" />
    </Svg>
  );
}

export function PanelRightIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" />
      <path d="M14.8 4.6v14.8" />
    </Svg>
  );
}

export function ArrowRightIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M4.5 12h15" />
      <path d="m13.2 5.8 6.3 6.2-6.3 6.2" />
    </Svg>
  );
}

export function ExternalIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M14 4.6h5.4V10" />
      <path d="M19.4 4.6 11 13" />
      <path d="M17.2 13.6V18a1.4 1.4 0 0 1-1.4 1.4H6A1.4 1.4 0 0 1 4.6 18V8.2A1.4 1.4 0 0 1 6 6.8h4.4" />
    </Svg>
  );
}

export function ChatIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M5.2 5.2h13.6A1.8 1.8 0 0 1 20.6 7v7.2a1.8 1.8 0 0 1-1.8 1.8H9.4L5 19.4v-3.4h.2A1.8 1.8 0 0 1 3.4 14.2V7a1.8 1.8 0 0 1 1.8-1.8Z" />
    </Svg>
  );
}

export function RocketIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M13.4 4.2c2.8-.7 4.8-.6 5.5.1.7.7.8 2.7.1 5.5L13.2 15.6 8.4 10.8Z" />
      <path d="M8.4 10.8 5.4 10.2 8.2 7.4h3.2M13.2 15.6l.6 3-2.8-2.8v-3.2" />
      <circle cx="14.8" cy="9.2" r="1.15" />
      <path d="M7.2 15.2c-1.3.7-2 2.5-2 3.8 1.3 0 3.1-.7 3.8-2" />
    </Svg>
  );
}

export function ChartIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M4 19.2h16" />
      <path d="M7.2 16.2v-4.4M12 16.2V7.2M16.8 16.2v-6.2" />
    </Svg>
  );
}

export function WrenchIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M14.6 4.4a4.1 4.1 0 0 0-4.7 5.5L4.4 15.4a1.8 1.8 0 0 0 2.5 2.5l5.5-5.5a4.1 4.1 0 0 0 5.4-4.8l-2.3 2.3-2.1-.2-.2-2.1Z" />
    </Svg>
  );
}

export function CodeIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="m8.2 7.2-4.6 4.8 4.6 4.8M15.8 7.2l4.6 4.8-4.6 4.8M13.4 5.4 10.6 18.6" />
    </Svg>
  );
}

export function HomeIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="M4.2 10.4 12 4.2l7.8 6.2V19a1.2 1.2 0 0 1-1.2 1.2h-3.8v-5.2H9.2v5.2H5.4A1.2 1.2 0 0 1 4.2 19v-8.6Z" />
    </Svg>
  );
}

export function LayersIcon(p: IconProps): React.ReactElement {
  return (
    <Svg {...p}>
      <path d="m12 4 8 4.2-8 4.2-8-4.2L12 4Z" />
      <path d="m4 12.2 8 4.2 8-4.2M4 15.8l8 4.2 8-4.2" />
    </Svg>
  );
}

/** The CodePilot mark as a monochrome glyph: trapezoid bar, forked blade mass,
 * right blade, and the dot — traced from the app icon's silhouette, flattened
 * into a single `currentColor` fill so it follows the surrounding text color on
 * every surface (web app, VSCode webview, IntelliJ JCEF panel). */
export function LogoMark({ className, size = 28 }: { className?: string; size?: number }): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      className={className}
      style={{
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        flexShrink: 0,
        display: "block",
      }}
    >
      <path d="M2.5 2.5 L19.6 2.5 L16.8 6.7 L4.8 6.7 Z" />
      <path d="M11.1 8.4 L15.6 8.4 L14.8 13.8 L13.8 19.3 L13.1 21.4 L12.5 19.5 L12.3 13.6 L12.2 13.2 L10.4 14.8 L8.3 17.1 L5.4 19.7 L5.1 20.1 L4.7 19.3 L6.1 13.4 Z" />
      <path d="M17.5 6.7 L20.7 6.7 L15.4 20.7 Z" />
      <circle cx="21.3" cy="2.9" r="0.9" />
    </svg>
  );
}

export function DotIcon({ className }: IconProps): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className ?? "h-4 w-4"}>
      <circle cx="12" cy="12" r="4.2" fill="currentColor" />
    </svg>
  );
}

/** Horizontal ellipsis for overflow / “More” menus. */
export function MoreHorizontalIcon({ className }: IconProps): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className ?? "h-4 w-4"} fill="currentColor">
      <circle cx="6" cy="12" r="1.45" />
      <circle cx="12" cy="12" r="1.45" />
      <circle cx="18" cy="12" r="1.45" />
    </svg>
  );
}

/** Spinning state mark for a tool that has not returned yet. */
export function SpinnerIcon({ className }: IconProps): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={`animate-spin ${className ?? "h-4 w-4"}`}>
      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="14 36" fill="none" />
    </svg>
  );
}
