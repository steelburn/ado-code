import React, { useEffect, useCallback, useRef } from "react"

export interface DialogProps {
	open: boolean
	onClose: () => void
	title?: string
	children: React.ReactNode
	actions?: React.ReactNode
}

const FOCUSABLE = [
	"button:not([disabled])",
	"[href]",
	"input:not([disabled])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	"[tabindex]:not([tabindex='-1'])",
].join(",")

let dialogSeq = 0

export const Dialog: React.FC<DialogProps> = ({ open, onClose, title, children, actions }) => {
	const backdropRef = useRef<HTMLDivElement>(null)
	const panelRef = useRef<HTMLDivElement>(null)
	const restoreFocusRef = useRef<HTMLElement | null>(null)
	// Stable id so the dialog can be labelled by its own title.
	const titleIdRef = useRef<string>("")
	if (!titleIdRef.current) titleIdRef.current = `dialog-title-${++dialogSeq}`

	const handleKeyDown = useCallback(
		(e: KeyboardEvent) => {
			if (e.key === "Escape") onClose()
		},
		[onClose]
	)

	// While open: remember where focus came from, move focus into the dialog,
	// keep Tab inside it, and put focus back on close.
	useEffect(() => {
		if (!open) return

		restoreFocusRef.current = document.activeElement as HTMLElement | null
		const panel = panelRef.current
		// NB: keep the call on its own const — a line starting with "(" right
		// after a declaration is parsed as a call, not a new statement.
		const first: HTMLElement | null = panel ? panel.querySelector(FOCUSABLE) : null
		const focusTarget: HTMLElement | null = first ?? panel
		focusTarget?.focus()

		const trap = (e: KeyboardEvent) => {
			if (e.key !== "Tab" || !panel) return
			const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
			if (items.length === 0) {
				e.preventDefault()
				panel.focus()
				return
			}
			const firstEl = items[0]
			const lastEl = items[items.length - 1]
			const active = document.activeElement
			if (e.shiftKey && (active === firstEl || active === panel)) {
				e.preventDefault()
				lastEl.focus()
			} else if (!e.shiftKey && active === lastEl) {
				e.preventDefault()
				firstEl.focus()
			}
		}

		document.addEventListener("keydown", handleKeyDown)
		document.addEventListener("keydown", trap, true)
		return () => {
			document.removeEventListener("keydown", handleKeyDown)
			document.removeEventListener("keydown", trap, true)
			const restore = restoreFocusRef.current
			// The trigger may be gone (e.g. the menu that opened this dialog).
			if (restore && document.contains(restore)) restore.focus()
		}
	}, [open, handleKeyDown])

	if (!open) return null

	return (
		<div
			ref={backdropRef}
			onClick={onClose}
			style={{
				position: "fixed",
				inset: 0,
				background: "rgba(0, 0, 0, 0.5)",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				zIndex: 1000,
			}}
		>
			<div
				ref={panelRef}
				role="dialog"
				aria-modal="true"
				aria-labelledby={title ? titleIdRef.current : undefined}
				tabIndex={-1}
				onClick={(e) => e.stopPropagation()}
				style={{
					background: "var(--vscode-editorWidget-background)",
					border: "1px solid var(--vscode-widget-border)",
					borderRadius: 6,
					padding: 16,
					minWidth: 320,
					maxWidth: "90%",
					color: "var(--vscode-foreground)",
					outline: "none", // the panel itself takes focus; its controls show the ring
				}}
			>
				{title && (
					<div
						id={titleIdRef.current}
						style={{ fontSize: "1.1em", fontWeight: 600, marginBottom: 12 }}
					>
						{title}
					</div>
				)}
				<div style={{ fontSize: "0.95em", marginBottom: actions ? 16 : 0 }}>{children}</div>
				{actions && (
					<div
						style={{
							display: "flex",
							justifyContent: "flex-end",
							gap: 8,
							borderTop: "1px solid var(--vscode-panel-border)",
							paddingTop: 12,
						}}
					>
						{actions}
					</div>
				)}
			</div>
		</div>
	)
}
