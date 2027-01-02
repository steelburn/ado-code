// src/webview-ui/src/components/ui/Icon.tsx
//
// Inline-SVG icon set for the webview. VS Code's codicon font is not available
// inside a webview without bundling the font file (and the CSP would have to
// allow a font-src), so the webview carries its own tiny set instead.
//
// Icons are stroke-based and painted with `currentColor`, which is what makes
// them survive High Contrast themes — an emoji glyph cannot be recoloured by
// the theme at all. Decorative by default (`aria-hidden`); pass `label` only
// when the icon is the sole carrier of meaning.

import React from "react"
import type { IconName } from "./iconNames"

/** 16x16 grid, 1.5px stroke, round caps/joins — matches codicon metrics. */
const GLYPHS: Record<IconName, React.ReactNode> = {
	check: <polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />,
	close: (
		<>
			<line x1="4" y1="4" x2="12" y2="12" />
			<line x1="12" y1="4" x2="4" y2="12" />
		</>
	),
	warning: (
		<>
			<path d="M8 2.4 14.6 13.6H1.4z" />
			<line x1="8" y1="6.4" x2="8" y2="9.6" />
			<circle cx="8" cy="11.7" r=".7" fill="currentColor" stroke="none" />
		</>
	),
	zap: <path d="M9.2 1.6 4.2 9h3.4L6.6 14.4 11.6 7H8.2z" />,
	sync: (
		<>
			<path d="M12.8 8a4.8 4.8 0 1 1-1.5-3.5" />
			<polyline points="12.8 2.6 12.8 5.4 10 5.4" />
		</>
	),
	gear: (
		<>
			<circle cx="8" cy="8" r="2.2" />
			<line x1="11.6" y1="8" x2="13.6" y2="8" />
			<line x1="10.55" y1="10.55" x2="11.96" y2="11.96" />
			<line x1="8" y1="11.6" x2="8" y2="13.6" />
			<line x1="5.45" y1="10.55" x2="4.04" y2="11.96" />
			<line x1="4.4" y1="8" x2="2.4" y2="8" />
			<line x1="5.45" y1="5.45" x2="4.04" y2="4.04" />
			<line x1="8" y1="4.4" x2="8" y2="2.4" />
			<line x1="10.55" y1="5.45" x2="11.96" y2="4.04" />
		</>
	),
	sliders: (
		<>
			<line x1="2.4" y1="5.2" x2="4.4" y2="5.2" />
			<circle cx="6" cy="5.2" r="1.6" />
			<line x1="7.6" y1="5.2" x2="13.6" y2="5.2" />
			<line x1="2.4" y1="10.8" x2="8.4" y2="10.8" />
			<circle cx="10" cy="10.8" r="1.6" />
			<line x1="11.6" y1="10.8" x2="13.6" y2="10.8" />
		</>
	),
	trash: (
		<>
			<path d="M3 4.6h10" />
			<path d="M6.5 4.6V3h3v1.6" />
			<path d="M4.7 4.6 5.4 13.6h5.2l.7-9" />
		</>
	),
	robot: (
		<>
			<rect x="3.2" y="5.2" width="9.6" height="8.2" rx="1.8" />
			<line x1="8" y1="5.2" x2="8" y2="2.8" />
			<circle cx="8" cy="2" r=".8" fill="currentColor" stroke="none" />
			<circle cx="6.1" cy="8.6" r=".9" fill="currentColor" stroke="none" />
			<circle cx="9.9" cy="8.6" r=".9" fill="currentColor" stroke="none" />
			<line x1="6.4" y1="11" x2="9.6" y2="11" />
		</>
	),
	target: (
		<>
			<circle cx="8" cy="8" r="5.6" />
			<circle cx="8" cy="8" r="2.6" />
			<circle cx="8" cy="8" r=".9" fill="currentColor" stroke="none" />
		</>
	),
	checkbox: <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2" />,
	"checkbox-checked": (
		<>
			<rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2" />
			<polyline points="5.4 8.2 7.2 10 10.8 6" />
		</>
	),
	lock: (
		<>
			<rect x="3.4" y="7" width="9.2" height="6.6" rx="1.4" />
			<path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" />
		</>
	),
	book: (
		<>
			<path d="M8 4.4C6.8 3.4 5 3.2 3.2 3.4v8.4c1.8-.2 3.6 0 4.8 1 1.2-1 3-1.2 4.8-1V3.4c-1.8-.2-3.6 0-4.8 1z" />
			<line x1="8" y1="4.4" x2="8" y2="12.8" />
		</>
	),
	link: (
		<>
			<path d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-1 1" />
			<path d="M9.4 6.6a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l1-1" />
		</>
	),
	file: (
		<>
			<path d="M9.2 2H4.6A1.6 1.6 0 0 0 3 3.6v8.8A1.6 1.6 0 0 0 4.6 14h6.8a1.6 1.6 0 0 0 1.6-1.6V5.4z" />
			<polyline points="9.2 2 9.2 5.4 13 5.4" />
		</>
	),
	clipboard: (
		<>
			<rect x="3.6" y="3.6" width="8.8" height="10" rx="1.4" />
			<path d="M6 3.6v-.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v.8z" />
		</>
	),
	wrench: (
		<path d="M10.4 2.2a3 3 0 0 0-3.6 4l-4 4a1.4 1.4 0 0 0 2 2l4-4a3 3 0 0 0 4-3.6l-1.8 1.8-1.6-1.6z" />
	),
	paperclip: (
		<path d="M11.4 6.6 6.8 11.2a2 2 0 0 1-2.8-2.8l5-5a2.8 2.8 0 0 1 4 4l-4.8 4.8" />
	),
	comment: (
		<path d="M2.6 4.6A1.6 1.6 0 0 1 4.2 3h7.6a1.6 1.6 0 0 1 1.6 1.6v5.2a1.6 1.6 0 0 1-1.6 1.6H7.4L4.2 14v-2.6A1.6 1.6 0 0 1 2.6 9.8z" />
	),
	clock: (
		<>
			<circle cx="8" cy="8" r="5.6" />
			<polyline points="8 4.6 8 8 10.6 9.4" />
		</>
	),
	search: (
		<>
			<circle cx="7" cy="7" r="4.2" />
			<line x1="10.2" y1="10.2" x2="13.6" y2="13.6" />
		</>
	),
	pencil: (
		<>
			<path d="M10.8 2.6 13.4 5.2 6 12.6l-3.4.8.8-3.4z" />
			<line x1="9.6" y1="3.8" x2="12.2" y2="6.4" />
		</>
	),
	flask: (
		<>
			<path d="M6.4 2.4h3.2v3.2l3.4 6.2a1.4 1.4 0 0 1-1.2 2.1H4.2a1.4 1.4 0 0 1-1.2-2.1l3.4-6.2z" />
			<line x1="5" y1="9.6" x2="11" y2="9.6" />
		</>
	),
	accessibility: (
		<>
			<circle cx="8" cy="3.2" r="1.4" />
			<path d="M3.4 6.4h9.2" />
			<path d="M8 6.4v3.4" />
			<path d="M8 9.8 5.8 13.8" />
			<path d="M8 9.8 10.2 13.8" />
		</>
	),
	rocket: (
		<>
			<path d="M8 1.6c2.4 1.6 3.6 4.2 3.6 7.2L8 11.4 4.4 8.8c0-3 1.2-5.6 3.6-7.2z" />
			<circle cx="8" cy="6" r="1.2" />
			<path d="M6 11.6 4.6 14.4" />
			<path d="M10 11.6l1.4 2.8" />
		</>
	),
	database: (
		<>
			<ellipse cx="8" cy="3.8" rx="4.6" ry="1.8" />
			<path d="M3.4 3.8v8.4c0 1 2.1 1.8 4.6 1.8s4.6-.8 4.6-1.8V3.8" />
			<path d="M3.4 8c0 1 2.1 1.8 4.6 1.8s4.6-.8 4.6-1.8" />
		</>
	),
	grid: (
		<>
			<rect x="2.6" y="2.6" width="4.6" height="4.6" rx="1" />
			<rect x="8.8" y="2.6" width="4.6" height="4.6" rx="1" />
			<rect x="2.6" y="8.8" width="4.6" height="4.6" rx="1" />
			<rect x="8.8" y="8.8" width="4.6" height="4.6" rx="1" />
		</>
	),
	film: (
		<>
			<rect x="2.4" y="3.4" width="11.2" height="9.2" rx="1.2" />
			<line x1="2.4" y1="6.4" x2="13.6" y2="6.4" />
			<line x1="2.4" y1="9.6" x2="13.6" y2="9.6" />
		</>
	),
	bricks: (
		<>
			<rect x="2.4" y="3.4" width="11.2" height="9.2" rx="1" />
			<line x1="2.4" y1="8" x2="13.6" y2="8" />
			<line x1="8" y1="3.4" x2="8" y2="8" />
			<line x1="5.2" y1="8" x2="5.2" y2="12.6" />
			<line x1="10.8" y1="8" x2="10.8" y2="12.6" />
		</>
	),
	palette: (
		<>
			<path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c1.4 0 1.4-1.6.6-2.2-.8-.6-.2-1.6.8-1.6h1.2a3.2 3.2 0 0 0 3.2-3.2A4.6 4.6 0 0 0 8 2.2z" />
			<circle cx="5.8" cy="6.2" r=".9" fill="currentColor" stroke="none" />
			<circle cx="8.6" cy="4.8" r=".9" fill="currentColor" stroke="none" />
			<circle cx="4.8" cy="9.4" r=".9" fill="currentColor" stroke="none" />
		</>
	),
	pointer: <path d="M5.4 2.8 11.6 8l-2.8.6 1.6 3.2-1.6.8-1.6-3.2-1.8 2z" />,
	sparkle: <path d="M8 2 9.4 6.6 14 8 9.4 9.4 8 14 6.6 9.4 2 8 6.6 6.6z" />,
	type: (
		<>
			<polyline points="3.6 4 12.4 4" />
			<line x1="8" y1="4" x2="8" y2="12.4" />
			<line x1="6" y1="12.4" x2="10" y2="12.4" />
		</>
	),
	rainbow: (
		<>
			<path d="M2.4 12.4a5.6 5.6 0 0 1 11.2 0" />
			<path d="M4.8 12.4a3.2 3.2 0 0 1 6.4 0" />
			<path d="M7.2 12.4a.8.8 0 0 1 1.6 0" />
		</>
	),
	cube: (
		<>
			<path d="M8 1.8 13.4 4.8v6.4L8 14.2 2.6 11.2V4.8z" />
			<polyline points="2.6 4.8 8 7.8 13.4 4.8" />
			<line x1="8" y1="7.8" x2="8" y2="14.2" />
		</>
	),
	globe: (
		<>
			<circle cx="8" cy="8" r="5.6" />
			<ellipse cx="8" cy="8" rx="2.4" ry="5.6" />
			<line x1="2.6" y1="8" x2="13.4" y2="8" />
		</>
	),
	building: (
		<>
			<rect x="2.6" y="6.4" width="4.4" height="7.2" />
			<rect x="7" y="3.4" width="6.4" height="10.2" />
			<line x1="8.8" y1="6.4" x2="11.6" y2="6.4" />
			<line x1="8.8" y1="9" x2="11.6" y2="9" />
		</>
	),
	"arrow-right": (
		<>
			<line x1="2.8" y1="8" x2="13.2" y2="8" />
			<polyline points="9.4 4.2 13.2 8 9.4 11.8" />
		</>
	),
	"arrow-left": (
		<>
			<line x1="13.2" y1="8" x2="2.8" y2="8" />
			<polyline points="6.6 4.2 2.8 8 6.6 11.8" />
		</>
	),
	"arrow-down": (
		<>
			<line x1="8" y1="2.8" x2="8" y2="13.2" />
			<polyline points="4.2 9.4 8 13.2 11.8 9.4" />
		</>
	),
	"arrow-up-right": (
		<>
			<line x1="4.4" y1="11.6" x2="11.6" y2="4.4" />
			<polyline points="6 4.4 11.6 4.4 11.6 10" />
		</>
	),
	"arrow-down-left": (
		<>
			<line x1="11.6" y1="4.4" x2="4.4" y2="11.6" />
			<polyline points="4.4 6 4.4 11.6 10 11.6" />
		</>
	),
	"corner-down-right": (
		<>
			<polyline points="4 3.4 4 9.4 11.6 9.4" />
			<polyline points="8.6 6.4 11.6 9.4 8.6 12.4" />
		</>
	),
	pause: (
		<>
			<rect x="4.4" y="3.4" width="2.6" height="9.2" rx=".6" fill="currentColor" stroke="none" />
			<rect x="9" y="3.4" width="2.6" height="9.2" rx=".6" fill="currentColor" stroke="none" />
		</>
	),
	play: <path d="M5 3.4 12.4 8 5 12.6z" />,
	help: (
		<>
			<circle cx="8" cy="8" r="5.6" />
			<path d="M6.6 6.4a1.5 1.5 0 1 1 2.2 1.4c-.6.3-.8.7-.8 1.4" />
			<circle cx="8" cy="11.4" r=".7" fill="currentColor" stroke="none" />
		</>
	),
	chart: (
		<>
			<line x1="3.2" y1="12.8" x2="3.2" y2="8" />
			<line x1="8" y1="12.8" x2="8" y2="3.6" />
			<line x1="12.8" y1="12.8" x2="12.8" y2="6.4" />
			<line x1="2.4" y1="13.6" x2="13.6" y2="13.6" />
		</>
	),
	save: (
		<>
			<path d="M3 3h7.4L13 5.6V13H3z" />
			<rect x="5.6" y="3" width="4.4" height="3.4" />
			<rect x="5.4" y="8.6" width="5.2" height="4.4" />
		</>
	),
	folder: (
		<path d="M2.4 5.4A1.4 1.4 0 0 1 3.8 4h2.4l1.4 1.6h4.6A1.4 1.4 0 0 1 13.6 7v4.6a1.4 1.4 0 0 1-1.4 1.4H3.8a1.4 1.4 0 0 1-1.4-1.4z" />
	),
	calendar: (
		<>
			<rect x="2.6" y="4" width="10.8" height="9.4" rx="1.4" />
			<line x1="2.6" y1="7.2" x2="13.4" y2="7.2" />
			<line x1="5.6" y1="2.4" x2="5.6" y2="4.6" />
			<line x1="10.4" y1="2.4" x2="10.4" y2="4.6" />
		</>
	),
	code: (
		<>
			<polyline points="6 4 2.4 8 6 12" />
			<polyline points="10 4 13.6 8 10 12" />
		</>
	),
	device: (
		<>
			<rect x="4.6" y="1.8" width="6.8" height="12.4" rx="1.4" />
			<line x1="7" y1="12" x2="9" y2="12" />
		</>
	),
	image: (
		<>
			<rect x="2.4" y="3.4" width="11.2" height="9.2" rx="1.2" />
			<circle cx="5.8" cy="6.4" r="1" />
			<polyline points="3 11.4 6.6 8.2 9 10.2 11 8.6 13.2 10.6" />
		</>
	),
	diamond: <path d="M8 2.2 13.4 8 8 13.8 2.6 8z" />,
	atom: (
		<>
			<circle cx="8" cy="8" r="1.4" />
			<ellipse cx="8" cy="8" rx="6" ry="2.6" />
			<ellipse cx="8" cy="8" rx="6" ry="2.6" transform="rotate(60 8 8)" />
			<ellipse cx="8" cy="8" rx="6" ry="2.6" transform="rotate(120 8 8)" />
		</>
	),
	triangle: <path d="M8 3 14 13H2z" />,
	list: (
		<>
			<line x1="5.4" y1="4.4" x2="13.4" y2="4.4" />
			<line x1="5.4" y1="8" x2="13.4" y2="8" />
			<line x1="5.4" y1="11.6" x2="13.4" y2="11.6" />
			<circle cx="3" cy="4.4" r=".8" fill="currentColor" stroke="none" />
			<circle cx="3" cy="8" r=".8" fill="currentColor" stroke="none" />
			<circle cx="3" cy="11.6" r=".8" fill="currentColor" stroke="none" />
		</>
	),
	bug: (
		<>
			<ellipse cx="8" cy="9.6" rx="3.2" ry="4" />
			<line x1="8" y1="5.6" x2="8" y2="3.4" />
			<line x1="6.4" y1="4.4" x2="5" y2="2.6" />
			<line x1="9.6" y1="4.4" x2="11" y2="2.6" />
			<line x1="4.9" y1="8.4" x2="2.6" y2="7.4" />
			<line x1="4.9" y1="11" x2="2.6" y2="12" />
			<line x1="11.1" y1="8.4" x2="13.4" y2="7.4" />
			<line x1="11.1" y1="11" x2="13.4" y2="12" />
		</>
	),
	person: (
		<>
			<circle cx="8" cy="5.2" r="2.4" />
			<path d="M3.6 13.4a4.4 4.4 0 0 1 8.8 0" />
		</>
	),
}

export type { IconName };

export interface IconProps extends Omit<React.SVGProps<SVGSVGElement>, "name" | "children"> {
	name: IconName
	/** Accessible name. Omit for decorative icons (they get `aria-hidden`). */
	label?: string
	size?: number
}

export function Icon({ name, label, size = 16, className, ...rest }: IconProps) {
	const decorative = !label
	return (
		<svg
			className={className ? `icon ${className}` : "icon"}
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			focusable="false"
			aria-hidden={decorative ? true : undefined}
			role={decorative ? undefined : "img"}
			aria-label={label}
			{...rest}
		>
			{GLYPHS[name]}
		</svg>
	)
}

export default Icon
