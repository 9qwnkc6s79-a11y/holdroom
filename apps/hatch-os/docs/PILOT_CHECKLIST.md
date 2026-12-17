# Hatch OS — controlled pilot checklist

The pilot is for feedback, not an enterprise production rollout. Use the real self-hosted model and the tester's own permitted connector accounts. Do not use demo replies as evidence of answer quality. Do not include customer records, invite codes, credentials, screenshots of private content or private QA fixtures in public issues.

## Before inviting testers

- Confirm the exact approved beta release and ensure the model responds on a fresh sign-in.
- Use individual tester credentials, not a shared account. Verify isolation of threads, saved facts and connector tokens.
- Verify Google mail, Drive and Calendar and Microsoft mail, OneDrive and Calendar separately if offered to the cohort. A connection badge alone is not a read test. Verify reconnect and revoked access without exposing tokens.
- Confirm real chat, follow-up, topic switch, a source-grounded lookup, an explicit not-found response, and a saved-memory round trip. Keep test prompts short and synthetic where possible.
- Check a stopped model turn stays stopped after reload; confirm errors and cold-start waits are understandable.
- Check web on iPhone-sized and desktop viewports. If using TestFlight, verify the actual distributed native build and API host. A web deployment does not update the installed iPhone app. A successful upload is not proof of availability: check the intended TestFlight group can install it. If native is not verified, run the pilot on iPhone Safari and a desktop browser after the web gates pass.
- Tell testers dictation is unavailable and that a cold serverless model can take longer to start. Do not promise an always-on GPU or production readiness.

## Suggested first session (about 10 minutes plus model wait)

1. Sign in, open Hatch, and ask: “Draft a three-line shift handoff for a fictional café. The grinder is down and the repair is at noon.” Open the same Hatch conversation on your second device with the same account and ask: “Make that friendlier and add that Maya owns the follow-up.” Check that it retains both facts and adds the owner without a rebrief. Record the device pair; mobile web to desktop is not native-to-web.
2. Connect one account you are allowed to use for this pilot. Ask for an email or file you can independently verify, then ask a specific follow-up about that item. Check whether the source opens and matches the answer.
3. Ask for a deliberately nonexistent record. Expect an honest "nothing found" or a specific connector error, not an invented result.
4. Ask Hatch to remember a harmless preference, start another conversation, and ask what it remembers. Review or remove the note in web Settings → Memory.
5. Ask for a draft, not a send. Confirm Hatch does not take an unapproved action.
6. Stop a slow reply if needed; reload and check the conversation.

## Feedback

Record device/browser, approximate time, the task you were trying to do, what you expected, what happened and whether it blocked you. Redact confidential text and use the private feedback channel provided by the pilot owner. In the web beta, Settings → Send feedback lets you leave a short note; redact confidential details from any optional screenshot before attaching it. Avoid public screenshots with account or firm content.

Rate answer usefulness, ability to follow context, ease of finding sources, responsiveness and overall ease of use separately. A slow but correct answer is a different issue from a quick wrong answer.

## Release decision

Block the pilot on account isolation, unapproved writes, unauthorized model/audio destinations, sign-in failure, unrecoverable chat, or a major connector failure in the cohort's intended workflow. Track model cold starts, incomplete answers, unsupported connectors and design friction explicitly. Keep the cohort small enough for direct observation and use feedback to choose the next fixes.
