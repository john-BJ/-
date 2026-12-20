import type { CSSProperties, ReactNode } from 'react'

interface IconProps {
  size?: number
  style?: CSSProperties
}

/** 全站统一线性图标（替代 emoji / 文字符号），统一 1.7 描边、currentColor */
function Svg({ size = 18, style, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: '0 0 auto', verticalAlign: '-0.18em', ...style }}
    >
      {children}
    </svg>
  )
}

export function CameraIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.2l1-1.6h6.6l1 1.6h1.2A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5z" />
      <circle cx="12" cy="13" r="3.2" />
    </Svg>
  )
}

export function GalleryIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M4.5 17l4.2-4.2a1.6 1.6 0 0 1 2.2 0L15 16.5M14 14l1.6-1.6a1.6 1.6 0 0 1 2.2 0L20 14.5" />
    </Svg>
  )
}

export function ArrowRightIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5 12h13M13 6l6 6-6 6" />
    </Svg>
  )
}

export function RotateLeftIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 5v5h5" />
      <path d="M4.6 10A8 8 0 1 1 5 16.5" />
    </Svg>
  )
}

export function RotateRightIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M20 5v5h-5" />
      <path d="M19.4 10A8 8 0 1 0 19 16.5" />
    </Svg>
  )
}

export function FlipIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M12 4v16M8 7l-4 5 4 5M16 7l4 5-4 5" />
    </Svg>
  )
}

export function CropIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M6 3v15h15M3 6h15v15" />
    </Svg>
  )
}

export function ExpandIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </Svg>
  )
}

export function CheckIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Svg>
  )
}

export function LockIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </Svg>
  )
}

export function DownloadIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14" />
    </Svg>
  )
}

export function RefreshIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M20 11a8 8 0 0 0-14.5-3.5L4 9M4 5v4h4M4 13a8 8 0 0 0 14.5 3.5L20 15M20 19v-4h-4" />
    </Svg>
  )
}

export function ReloadIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 12a8 8 0 0 1 13.7-5.6L20 8M20 4v4h-4" />
      <path d="M20 12a8 8 0 0 1-13.7 5.6L4 16M4 20v-4h4" />
    </Svg>
  )
}

export function ListIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
    </Svg>
  )
}

export function CalendarIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="4" y="5.5" width="16" height="14.5" rx="2.2" />
      <path d="M4 10h16M8 3.5v4M16 3.5v4M8.5 14h2M13.5 14h2M8.5 17h2" />
    </Svg>
  )
}

export function CompassIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M15.5 8.5l-2 5-5 2 2-5z" />
    </Svg>
  )
}
