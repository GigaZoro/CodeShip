## 2027-01-02 — A failed 1Password read says why, and asks once

- When CodeShip cannot read a secret from 1Password, it now tells you what to do: unlock the app, check the reference, give the service account access to the vault, or wait because 1Password limits the reads. The server log names the source and the reason, never the secret or its reference.
- One deleted item no longer makes CodeShip read all your other secrets one by one. It leaves that item out and asks once more for the rest, which uses fewer of a service account's daily reads.
- When 1Password is locked, or nobody answers, CodeShip no longer opens one approval window after another.
- CodeShip refuses to save a 1Password reference that its source cannot read. On Linux that is one with a space or a query, which used to be saved and then never worked. It also refuses a new sign-in method for a source that would leave such references behind.
