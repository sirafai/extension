// The addresses the popup sends people to. One place, so a moved page is one edit.

/** Where Siraf itself is downloaded (popup v2's "Don't have Siraf?"). */
export const DOWNLOAD_URL = 'https://github.com/sirafai/releases/releases/latest';

/** Opens the app: the desktop registers `siraf://` (popup v2). Any path means
 *  "show Siraf"; a web link can ask for no more than that. */
export const OPEN_APP_URL = 'siraf://open';

/** Chrome's own page for changing an extension's keyboard shortcuts. */
export const SHORTCUTS_URL = 'chrome://extensions/shortcuts';
