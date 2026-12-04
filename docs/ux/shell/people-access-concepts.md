# People and access: design review and alternatives

Option C was approved and informs the implemented owner view. Compare the three layouts in the [interactive concept](people-access-concepts.html); this standalone mock uses fictional data, makes no requests and does not change access. A and B remain alternatives, not implemented layouts.

## Review

The previous owner layout put role and removal controls beside every account ID, followed by the invitation form and list. This made scanning difficult and pushed invitations down the page. The implemented layout retains full account IDs because the member API does not provide names; IDs do not readily help an owner recognize a person.

The two lists represent different states: members already have access; invitations do not grant it until accepted. Keep that distinction explicit. A non-owner still needs their own role and **Leave building**, but must not see owner-only member or invitation details.

Member paging now asks before discarding a changed role and moves focus to the access heading while the page reloads. Ranges are status announcements. Section changes are blocked while an operation or confirmation is pending, so switching cannot interrupt an invitation update.

## Options

| Option | Structure | Advantages | Trade-offs |
|---|---|---|---|
| A: Tabs with inline controls | Separate **Members** and **Invitations** tabs; keep role and removal controls in each member row. | Clear separation and fewer competing sections. | Busy rows remain; switching tabs hides the other list. |
| B: Lists with Modify | Show both lists on one page, with a **Modify** action that reveals the selected member's controls. | Easy to see both states; quieter scanning and fewer accidental actions. | More vertical scrolling; invitations can still be far below a long member page. |
| C: Sections and Modify **(approved)** | Separate the lists and reveal controls only for the selected member. | Clear state boundaries, compact rows and consistent navigation. | An additional action is required to edit; section switches must handle an open draft safely. |

The implemented C view keeps the building selector, viewer's role and **Leave building** above the tabs. **Invitations** contains the invitation form and pending list. **Modify** reveals one member's controls; confirmations identify the member.

## Implementation safeguards and verification

- Preserve owner-only access checks, server-side authorization, MFA, last-owner protection and explicit confirmation for role changes, removals and self-leave. Do not equate application administration with building ownership.
- Keep separate loading, empty, denied, error, verification and uncertain-update states for each list. Refresh authoritative data after mutations; never replay a mutation after verification. Retain the existing explicit check for uncertain operations.
- Guard unsaved role and invitation drafts on tab or building changes. Retain same-account drafts through reauthentication; discard protected drafts on account change or confirmed access loss. Restore focus after cancelling or completing an edit.
- Use bounded pagination with the current range and total for each owner list. Keep the active tab and current building understandable to keyboard and screen-reader users; use semantic navigation or implement the full keyboard interaction if adopting ARIA tabs.
- The current member API returns account IDs and roles, not names or email addresses. Displaying recognizable names or emails would require an explicitly authorized data source, privacy review and defined behavior when identity details are unavailable. Do not derive identity from an ID or assume application-admin permissions.
- Verify desktop, 320px mobile, keyboard navigation, focus, zoom, drafts, pagination and real authentication/authorization states. The mock is not evidence of deployment or production behavior.

See the [current Users & access behavior](ux.md#users-access) and [shared design language](../design-language.md).
