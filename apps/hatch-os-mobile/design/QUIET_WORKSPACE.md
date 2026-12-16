# Hatch OS — Quiet Workspace and Fold

Approved design direction, December 15–16, 2026. This replaces the old ghost avatar and blue-plasma splash. Use the existing assistant-first messenger layout and working controls; this is a product styling/identity update, not a different harness.

## Visual system

- Canvas warm ivory `#FCFBF8`, raised content white, quiet chrome `#F3F0EB`, desktop roster `#F5F3EF`.
- Ink `#252422`, secondary `#45423E`, muted `#696661`, hairlines `#E5E1DA`.
- Existing primary violet `#6B4FD8`. Do not introduce blue accents. User bubbles use violet; assistant replies read as plain, spacious text on the canvas. Sources and approval cards remain visibly actionable and grounded, with a subtle border.
- Preserve the assistant roster, search/add controls, seeded assistants, pinned and hidden controls, continuing thread, attach and Send positions, and Details/Library/Computer/Routines. No artificial feature claims or canned product content. Use native system type on iPhone; web uses its existing UI font.
- Touch targets stay at least 44 pt where possible. Respect reduced motion and light status-bar contrast.

## Fold presence

Six overlapping violet forms, approved after the motion study. The static ready mark is used as the Hatch identity and app icon. The working atlas is a local 24-frame 2360 ms loop; it opens in a wave while a real current turn is in flight. A lifted fold means an actual unresolved approval. Stop animation when the turn stops or completes; never derive approval from answer prose. Keep explicit, truthful status text and the existing approval action card, not just a visual signal. Use the static working image for reduced motion or on backgrounded native sessions. The native and web assets are offline, and no new renderer or external API is required.

The existing icon asset paths now contain Fold for app and PWA use. The site marketing identity and prices are intentionally unchanged until a separate product decision. The web header/roster keep the mark small, and only current progress animates.

## Launch

The index route moves to the roster or sign-in as soon as session hydration is ready. There is no timed morph, no artificial branded wait, no giant sphere and no fake percentage. The native splash is a small static Fold on the same canvas. Loading placeholders appear only while the assistants are actually loading; errors and Retry remain visible. The native iOS status bar uses dark text on the light background.

## Verification

Unit and browser QA should test real UI controls, truthful status changes, reduced-motion fallback, cancellation and account isolation. Test the actual distributed iPhone build after separately authorized native distribution. A web preview is not a new TestFlight build. Do not enable the unavailable voice feature or send audio to outside services as part of this redesign.
