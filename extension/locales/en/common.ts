/* THE ENGLISH CATALOG for the extension's one surface, the toolbar popup
 * (ADR-0010).
 *
 * Same shape as the desktop's — keys grouped by what says them, `{{name}}`
 * interpolation, `_one` / `_other` for a count — but NOT the same machinery.
 * The desktop runs i18next because it has a React tree, a language switcher and
 * two hundred strings; this popup is a few dozen lines of DOM building and about
 * twenty strings, and shipping a translation framework into an MV3 bundle to
 * hold them would cost more than it carries. `lib/i18n.ts` is the whole runtime.
 *
 * There is no language SWITCHER here either, and that is deliberate: an
 * extension has no settings surface worth the name, and the browser already
 * knows what language its owner reads. The popup follows it.
 */

const en = {
  popup: {
    title: 'Siraf',
    subtitle: 'Backfill your X bookmarks',

    /* The dot and the word are one line: "● Siraf is open". */
    connectedOpen: 'Siraf is open',
    connectedClosed: 'Siraf is closed',
    versionMismatch: 'Update needed — extension and Siraf versions differ.',
    queued_one: '{{count}} capture queued — will sync when Siraf is open.',
    queued_other: '{{count}} captures queued — will sync when Siraf is open.',
    openFirst: 'Open Siraf first, then retry.',

    lastN: 'Last {{count}}',
    importAll: 'Import All',
    replayExperimental: '⚡ Replay import (experimental)',

    chromeHeading: 'Chrome bookmarks',
    importChrome: 'Import Chrome bookmarks',
    captureChrome: 'Capture new Chrome bookmarks',
    pinterestHeading: 'Pinterest',
    capturePinterest: 'Show “Save to Siraf” on Pinterest',
    chromeOpenFirst: 'Open Siraf first, then import.',
    busy: 'Another import is already running. Wait for it to finish, then retry.',
    chromeImported_one: 'Imported {{count}} Chrome bookmark.',
    chromeImported_other: 'Imported {{count}} Chrome bookmarks.',

    syncHeading: 'Multi-device sync',
    syncToggle: 'Periodically check X for bookmarks from other devices',
    syncNote:
      'Opens X briefly in the background every few hours to catch bookmarks from your other devices.',

    confirmAll:
      'Import ALL bookmarks? This opens your bookmarks and scrolls the whole timeline — it can take a while.',
    confirmAllYes: 'Import all',

    importing: 'Importing… {{imported}} imported · {{scanned}} scanned',
    replaying: 'Replaying… {{imported}} imported',
    replayingNote: 'Background import — no tab, no scrolling.',
    cancelImport: 'Cancel import',
    back: 'Back',

    /* The redesign (2026-12-15): a status pill, then one state card. */
    pillConnected: 'Connected',
    pillClosed: 'Siraf closed',
    pillWaiting: 'Waiting',
    pillBlocked: 'Not allowed',
    pillProblem: 'Problem',

    readyTitle: 'Ready to save',
    readyBody: 'Bookmark a post on X and it lands in Siraf.',
    closedTitle: 'Siraf is closed',
    closedBody: 'Open Siraf on this Mac to save. Nothing is lost while it is closed.',
    approvalTitle: 'Allow it in Siraf',
    approvalBody: 'Siraf is asking whether this extension may save to your library. The code below should match the one Siraf shows.',
    approvalNote: 'Bookmarks you make meanwhile wait here and are saved once you allow.',
    codeLabel: 'Code',
    heldQueued_one: '{{count}} capture is waiting here — it is saved once Siraf allows this extension.',
    heldQueued_other: '{{count}} captures are waiting here — they are saved once Siraf allows this extension.',
    deniedTitle: 'Not allowed',
    deniedBody: 'Siraf did not allow this extension to save. To allow it later: Siraf → Settings → Extensions.',
    savingTitle: 'Saving…',
    savingBody: 'Sending your bookmark to Siraf.',
    savingImportTitle: 'Importing from X…',
    savedTitle: 'Saved',
    savedBody: 'It is in your library.',
    savedFrom: 'Saved from {{label}}.',
    errorVersionTitle: 'Update needed',
    errorVersionBody: 'This extension and Siraf are different versions. Update both to the latest.',
    errorSignedOutTitle: 'Signed out of X',
    errorSignedOutBody: 'Sign in to X, then try again.',
    errorRateTitle: 'X asked to slow down',
    errorRateBody: 'The import stopped. Try again in a while.',
    errorChallengeTitle: 'X wants a check',
    errorChallengeBody: 'X asked for a security check, so the import stopped.',
    errorFailedTitle: 'Not saved',
    errorFailedBody: 'We will keep trying. If it goes on, open Siraf again.',
    retry: 'Try again',
    xHeading: 'Import from X',
  },

  /* OS notifications. The surface most likely to be read away from Siraf — and,
   * until now, the only one that was English-only no matter what the browser's
   * language was. Wording deliberately mirrors `overlay.*`, which says the same
   * things on x.com. */
  /* Popup v2 (2026-12-16). */
  v2: {
    pillConnected: 'Connected',
    notRunningTitle: 'Siraf isn’t running',
    notRunningBody: 'Open it and the extension connects by itself. Nothing you save is lost meanwhile.',
    openSiraf: 'Open Siraf',
    download: 'Don’t have Siraf? Download it',
    settings: 'Settings',
    back: 'Back',
    outStored: 'Saved to Siraf',
    outDuplicate: 'Already in Siraf',
    outTombstoned: 'You deleted this in Siraf before; it stays deleted',
    outQueued: 'Kept here — it is saved when Siraf opens',
    outSent: 'Saving to Siraf…',
    outCanceled: 'Canceled',
    outNotAPage: 'This page can’t be saved',
    outTooLarge: 'Too large to save (32 MB at most)',
    outUnsupported: 'Siraf keeps pictures, videos and PDFs',
    outClosed: 'Open Siraf first, then try again',
    outNotPaired: 'Allow this extension in Siraf first',
    outFailed: 'Not saved',
    regionHint: 'Drag over what to save · Esc to cancel',
    captureHeading: 'Save',
    region: 'Region',
    visible: 'What shows',
    fullPage: 'Whole page',
    savePage: 'Save page',
    saveLink: 'Save as bookmark',
    addFile: 'Add file',
    inSiraf: 'This page is in Siraf',
    mediaMissing_one: 'This page is in Siraf; 1 file of it is not on this Mac yet.',
    mediaMissing_other: 'This page is in Siraf; {{count}} files of it are not on this Mac yet.',
    downloadMedia_one: 'Download media (1)',
    downloadMedia_other: 'Download media ({{count}})',
    downloading: 'Downloading in Siraf — its progress shows there',
    sourcesHeading: 'What Siraf saves',
    xTitle: 'X bookmarks',
    xNote: 'Saves a post when you bookmark it on x.com. Siraf reads only what x.com already sent to this browser and asks X for nothing more.',
    syncLater: 'Turns on after your first save from X.',
    chromeTitle: 'Chrome bookmarks',
    chromeNote: 'Saves each bookmark you add in Chrome, read from Chrome itself. Off by default.',
    pinterestTitle: 'Pinterest',
    pinterestNote: 'Adds “Save to Siraf” to pins. Pinterest’s terms don’t allow tools like this, and accounts are sometimes restricted. Siraf reads only pages you open and requests nothing on its own. Asks for Pinterest access when switched on.',
    instagramTitle: 'Instagram saves',
    instagramNote: 'Saves posts as you scroll your saved feed. Instagram’s terms don’t allow this, and accounts are sometimes restricted. Siraf requests nothing on its own.',
    instagramMissing: 'Not in this version of the extension.',
    shortcutsHeading: 'Keyboard shortcuts',
    noShortcut: 'Not set',
    changeShortcuts: 'Change shortcuts in Chrome',
    menuPage: 'Save page to Siraf',
    menuLink: 'Save link to Siraf',
    addFileTitle: 'Add files to Siraf',
    addFileBody: 'Pictures, videos and PDFs, up to 32 MB each. Siraf keeps a copy; the file stays where it is.',
    addFileHint: 'Drop files here',
    addFileChoose: 'Choose files',
  },
  notify: {
    backfillDone_one: 'Imported {{count}} bookmark from X.',
    backfillDone_other: 'Imported {{count}} bookmarks from X.',
    backfillEmpty: 'No new bookmarks to import.',
    canceled: 'Import canceled — imported {{imported}}.',
    signedOut: 'Sign in to X, then retry the import.',
    challenge: 'X asked for a challenge — the import stopped.',
    rateLimited: 'X is rate-limiting — the import stopped. Try again later.',
    failed: 'The import stopped early. Nothing was lost — try again.',
    replayDone_one: 'Replay import — {{count}} bookmark.',
    replayDone_other: 'Replay import — {{count}} bookmarks.',
    chromeDone_one: 'Imported {{count}} Chrome bookmark.',
    chromeDone_other: 'Imported {{count}} Chrome bookmarks.',
    openFirst: 'Open Siraf first, then retry.',
    queueFull_one:
      'Siraf is offline — the queue is full, so the oldest {{count}} capture was dropped.',
    queueFull_other:
      'Siraf is offline — the queue is full, so the oldest {{count}} captures were dropped.',
    replayNeedsTemplate: 'Open x.com/i/bookmarks once so replay can capture the request, then retry.',
    chromeImportNudge: 'Chrome finished importing bookmarks — run a Batch Import to bring them in.',
  },

  /* The panel the orchestrator draws ON x.com while a backfill runs — a
   * different surface from the popup, and the only one that appears over
   * someone else's page. */
  overlay: {
    saved: 'Saved to Siraf',
    instagramBatch_one: 'Sent {{count}} saved post to Siraf',
    instagramBatch_other: 'Sent {{count}} saved posts to Siraf',
    importing: 'Importing… {{imported}} imported · {{scanned}} scanned',
    cancel: 'Cancel',
    rateLimited: 'Rate limited — resuming in ~{{minutes}} min',
    canceled: 'Import canceled — imported {{imported}}.',
    signedOut: 'Sign in to X, then retry.',
    challenge: 'X asked for a challenge — stopped.',
    done: 'Done — imported {{imported}}.',
    pinterestPin: 'Save this pin to Siraf',
    pinterestPage: 'Save these pins to Siraf',
    pinterestWorking: 'Saving…',
    pinterestDone_one: 'Saved 1 pin to Siraf',
    pinterestDone_other: 'Saved {{count}} pins to Siraf',
    pinterestSent: 'Sent to Siraf',
    pinterestNone: 'No pins found here yet. Scroll a little and try again.',
  },
} as const;

/** Same shape, every leaf widened back to `string` — what `fa/common.ts` is
 *  held to, so a key English has and Farsi does not is a type error there. */
type Translated<T> = { [K in keyof T]: T[K] extends string ? string : Translated<T[K]> };

export type Catalog = Translated<typeof en>;

export default en;
