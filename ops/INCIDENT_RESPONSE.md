# Security incident response — B Ledger

What to do when customer or business data may have been seen, changed or lost by someone who should not have it.
The public promise this plan keeps is on `/privacy` and `/terms`: **affected merchants are told within 72 hours.**

**Owner of this plan:** the B Ledger administrator (the person with VPS and GitHub access). Review it once a year and
after every incident.

## What counts as an incident

- A leaked secret: a server `.env` value, `COURIER_SECRET_KEY`, the backup age key, a Shopify app secret, a GitHub token,
  an SSH key, a staff password.
- Someone signed in who should not be (an unknown device in a user's _Where you're signed in_ list, a sign-in alert
  nobody recognises).
- Customer data opened in a way that does not fit the work (`GET /api/v1/system/access-log` — many customers or exports
  by one person, odd hours, an unknown address).
- The server, database or a backup reached by an outsider; a lost phone or laptop that was signed in.
- Data lost or damaged (a bad migration, a wrong reset).

## 1. Contain — first hour

1. Write down the time it was found and by whom. Keep notes as you go (what, when, who).
2. Stop the leak:
   - **A person's account:** switch the person off in Users (a switched-off account is refused on its next request),
     and sign out their devices (Users → the person → devices, or `POST /api/v1/users/:id/sign-out-all` as an Admin).
     Switch them back on only after a new password.
   - **A secret:** rotate it now (below). A secret pushed to a repo is burned even after the commit is removed.
   - **The server:** if an outsider may be on it, take a disk snapshot first (evidence), then close access (revoke the
     `github-deploy` key line in `authorized_keys`, change SSH keys, stop `bledger-api` if data is still leaving).
3. Do not delete logs. Save `journalctl -u bledger-api` for the period and an export of the access log.

| Secret                    | How to rotate                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `JWT_SECRET` / refresh    | change in `.env`, restart — every device signs in again                                  |
| `COURIER_SECRET_KEY`      | new key, then re-enter every courier key (Integrations); old ciphertext is unreadable    |
| PostEx / TCS keys         | regenerate on the courier's portal, enter again in Integrations                          |
| Shopify app secret        | rotate in the Shopify Dev Dashboard, update `SHOPIFY_*` in `.env`, restart               |
| Backup age key            | new keypair, update the backup script, keep the old private key only to read old backups |
| GitHub token / deploy key | revoke on GitHub; delete the `github-deploy` line on the VPS and issue a new one         |
| SMTP password             | change at the mail provider, update `.env`, restart                                      |

## 2. Assess — within 24 hours

- Which businesses, which customers, which fields (name, phone, address, amounts)? Use the access log (`business`,
  `user`, `ref`, `from`/`to`) and the server logs.
- Was it only seen, or also changed or deleted? Compare with the latest clean backup if needed
  (`backend/ops/backup/README.md`).
- Is it still happening?

## 3. Notify — within 72 hours of finding it

- **Each affected merchant** (the business owner): what happened, what data, when, what we have done, what they should do.
- **Shopify**, when the data came from Shopify, through the Partner Dashboard / support, as their partner terms require.
- Help each merchant tell its own customers where the law or Shopify requires it; the merchant decides, we supply facts.
- If the facts are not all known by 72 hours, send what is known and follow up.

## 4. Recover

- Restore damaged data from the backup (test the restore on a copy first).
- Fix the cause (code fix through the normal PR, tighter permissions, a new check).
- Watch the access log and sign-in alerts closely for two weeks.

## 5. Learn — within two weeks

Write a short note: timeline, cause, what worked, what to change. Add the change to CLAUDE.md §7 if it is a known gap,
and update this plan.
