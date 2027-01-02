// src/webview-ui/src/components/SkillCatalog/categoryIcons.ts
//
// Single source of truth for skill-category iconography. Three copies of an
// emoji map used to live in SkillCard.tsx, SkillDetail.tsx and index.tsx; they
// now resolve to Icon names (components/ui/Icon.tsx) so the glyphs are painted
// with `currentColor` and stay legible in High Contrast themes.
//
// `iconForEmoji` translates the emoji the registry ships in `Skill.icon`
// (src/shared/skillTypes.ts) into the matching icon; when the registry sends
// something we do not know, callers fall back to `categoryIcon(category)`.

import type { IconName } from '../ui/iconNames';

/** Category slug -> icon. Keys mirror `SkillCategory` plus the catalog's own. */
export const CATEGORY_ICONS: Record<string, IconName> = {
	'code-review': 'search',
	documentation: 'pencil',
	testing: 'flask',
	refactoring: 'sync',
	security: 'lock',
	performance: 'zap',
	accessibility: 'accessibility',
	deployment: 'rocket',
	database: 'database',
	custom: 'grid',
	motion: 'film',
	systems: 'bricks',
	visual: 'palette',
	interaction: 'pointer',
	craft: 'sparkle',
	taste: 'target',
	typography: 'type',
	color: 'rainbow',
	'3d': 'cube',
	frontend: 'globe',
	architecture: 'building',
	debugging: 'bug',
	'code-quality': 'check',
	tooling: 'wrench',
	video: 'film',
	frameworks: 'cube',
};

/** No category, no clue: a neutral sparkle rather than a broken glyph. */
export const DEFAULT_CATEGORY_ICON: IconName = 'sparkle';

export function categoryIcon(category: string | undefined): IconName {
	return (category && CATEGORY_ICONS[category]) || DEFAULT_CATEGORY_ICON;
}

/** Emoji that appear in registry-provided `Skill.icon` values. */
const EMOJI_ICONS: Record<string, IconName> = {
	'🎯': 'target',
	'⚡': 'zap',
	'🔍': 'search',
	'📝': 'pencil',
	'🧪': 'flask',
	'♻️': 'sync',
	'♻': 'sync',
	'🔒': 'lock',
	'🔐': 'lock',
	'♿': 'accessibility',
	'🚀': 'rocket',
	'🗄️': 'database',
	'🗄': 'database',
	'🧩': 'grid',
	'🎬': 'film',
	'🧱': 'bricks',
	'🎨': 'palette',
	'👆': 'pointer',
	'✨': 'sparkle',
	'✦': 'sparkle',
	'🔤': 'type',
	'🌈': 'rainbow',
	'🧊': 'cube',
	'🌐': 'globe',
	'🏗️': 'building',
	'🏗': 'building',
	'🐛': 'bug',
	'✅': 'check',
	'🔧': 'wrench',
	'📦': 'cube',
	'📘': 'book',
	'📄': 'file',
	'📋': 'clipboard',
	'🔗': 'link',
	'💬': 'comment',
	'📎': 'paperclip',
	'🕐': 'clock',
	'🤖': 'robot',
	'📊': 'chart',
	'💾': 'save',
	'📁': 'folder',
	'📅': 'calendar',
	'🧭': 'globe',
	'🛠️': 'wrench',
	'🛠': 'wrench',
	'🧠': 'sparkle',
	'🐍': 'code',
	'⚛️': 'code',
	'⚛': 'code',
	'🐘': 'code',
	'📱': 'device',
	'📲': 'device',
	'🖼️': 'image',
	'🖼': 'image',
	'🔷': 'diamond',
	'👤': 'person',
	'❔': 'help',
	'⚠️': 'warning',
	'⚠': 'warning',
};

/** Emoji -> icon; `undefined` when the glyph is not one we know. */
export function iconForEmoji(emoji: string | undefined): IconName | undefined {
	if (!emoji) {
		return undefined;
	}
	// Strip variation selectors so '🗄️' and '🗄' both resolve.
	return EMOJI_ICONS[emoji] ?? EMOJI_ICONS[emoji.replace(/\uFE0F/g, '')];
}
