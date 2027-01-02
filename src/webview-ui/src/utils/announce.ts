/**
 * Screen-reader announcements for actions that produce no visible change
 * (copy to clipboard, delete, save). One shared visually-hidden polite live
 * region — the webview had no way to say "done".
 */
let region: HTMLElement | null = null

function ensureRegion(): HTMLElement {
	if (region && document.body.contains(region)) return region
	const el = document.createElement("div")
	el.setAttribute("aria-live", "polite")
	el.setAttribute("aria-atomic", "true")
	el.setAttribute("role", "status")
	// Visually hidden, still in the accessibility tree.
	el.style.cssText =
		"position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;"
	document.body.appendChild(el)
	region = el
	return el
}

export function announce(message: string): void {
	const el = ensureRegion()
	// Re-setting the same text is silent — clear, then write.
	el.textContent = ""
	window.setTimeout(() => {
		el.textContent = message
	}, 50)
}
