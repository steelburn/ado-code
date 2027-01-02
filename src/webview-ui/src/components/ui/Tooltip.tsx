import React, { useState, useCallback, useId } from "react"
import { cn } from "./cn"

export type TooltipSide = "top" | "bottom" | "left" | "right"

export interface TooltipProps {
	content: React.ReactNode
	children: React.ReactElement
	side?: TooltipSide
	className?: string
}

const sideStyles: Record<TooltipSide, React.CSSProperties> = {
	top: { bottom: "100%", left: "50%", transform: "translateX(-50%)", marginBottom: 6 },
	bottom: { top: "100%", left: "50%", transform: "translateX(-50%)", marginTop: 6 },
	left: { right: "100%", top: "50%", transform: "translateY(-50%)", marginRight: 6 },
	right: { left: "100%", top: "50%", transform: "translateY(-50%)", marginLeft: 6 },
}

export const Tooltip: React.FC<TooltipProps> = ({ content, children, side = "top", className }) => {
	const [visible, setVisible] = useState(false)
	// Links the bubble to the trigger so a screen reader reads the hint.
	const tipId = useId()

	const show = useCallback(() => setVisible(true), [])
	const hide = useCallback(() => setVisible(false), [])

	return (
		<span
			style={{ position: "relative", display: "inline-flex" }}
			onMouseEnter={show}
			onMouseLeave={hide}
			onFocus={show}
			onBlur={hide}
			aria-describedby={visible ? tipId : undefined}
		>
			{children}
			{visible && (
				<span
					className={cn(className)}
					style={{
						position: "absolute",
						zIndex: 9999,
						...sideStyles[side],
						background: "var(--vscode-editorHoverWidget-background)",
						color: "var(--vscode-editorHoverWidget-foreground)",
						border: "1px solid var(--vscode-editorHoverWidget-border)",
						borderRadius: 4,
						padding: "4px 8px",
						fontSize: "0.8em",
						lineHeight: 1.4,
						// Wrap instead of nowrap: with maxWidth 300 a long hint used to
						// run straight out of its own bubble.
						whiteSpace: "normal",
						width: "max-content",
						maxWidth: "min(300px, 80vw)",
						pointerEvents: "none",
						boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
					}}
					id={tipId}
					role="tooltip"
				>
					{content}
				</span>
			)}
		</span>
	)
}
