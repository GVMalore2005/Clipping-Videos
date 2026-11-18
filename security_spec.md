# Security Specification & Payload-First TDD

## 1. Data Invariants
1. **Owner Isolation**: Every `UserProfile`, `ClipProject`, and `ShortClip` document belongs strictly to a single verified Firebase Auth user (`request.auth.uid` with `request.auth.token.email_verified == true`).
2. **Master Gate Hierarchy**: A `ShortClip` under `/projects/{projectId}/clips/{clipId}` cannot exist without a valid parent `ClipProject` at `/projects/{projectId}` owned by the same `request.auth.uid` (verified via `getAfter` on create and `get` on read/update/delete).
3. **Immutability**: `uid`, `id`, `projectId`, `ownerId`, and `createdAt` can never be changed after creation.
4. **Temporal Integrity**: `createdAt` must equal `request.time` on creation; `updatedAt` must equal `request.time` on creation and every update.
5. **Terminal State Locking**: Once a `ClipProject` transitions to `status == 'archived'`, no further updates are permitted on that project document.
6. **Bounded Payloads & IDs**: All document IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), all strings have strict `.size()` bounds, and `captions` is strictly bounded to `<= 120` items with typed first-element validation.
7. **Zero Query Delegation**: `allow list` on `projects` and `clips` explicitly enforces `resource.data.ownerId == request.auth.uid` with zero `get()` calls; `allow list` on `users` is completely forbidden (`false`).

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Return PERMISSION_DENIED)
1. **Unauthenticated Create**: `POST /projects/proj_1` with `request.auth == null`.
2. **Unverified Email Spoof**: `POST /projects/proj_1` with `request.auth.token.email_verified == false`.
3. **Identity Spoofing**: `POST /projects/proj_1` where `ownerId` is `"victim_uid"` while authenticated as `"attacker_uid"`.
4. **Shadow / Ghost Field Injection**: `POST /projects/proj_1` containing all valid fields plus `"isAdmin": true` or `"unlimitedQuota": true`.
5. **Client Timestamp Forgery**: `POST /projects/proj_1` with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time`.
6. **ID Poisoning**: `POST /projects/../../admin_hack` or a 1.5KB string document ID.
7. **Orphaned Subcollection Write**: `POST /projects/nonexistent_proj/clips/clip_1` where parent project does not exist or belongs to another user.
8. **Cross-Tenant List Scraping**: `LIST /projects` without `where('ownerId', '==', auth.uid)` or querying another user's `ownerId`.
9. **Users Collection Enumeration (PII Leak)**: `LIST /users` or `GET /users/other_uid`.
10. **Value Poisoning on Update**: `PATCH /projects/proj_1/clips/clip_1` changing `captionStyle` to `"invalid_style"` or `title` to a 5,000-character string.
11. **Immutable Owner Tampering**: `PATCH /projects/proj_1` attempting to include `ownerId` in `affectedKeys()`.
12. **Post-Terminal Mutation**: `PATCH /projects/proj_1` attempting to modify `title` after `status` is already `'archived'`.
