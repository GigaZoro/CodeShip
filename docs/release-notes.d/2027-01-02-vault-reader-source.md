## 2027-01-02 — 1Password can be read without asking anyone

- On a Mac or Linux server with a vault reader, a 1Password source can use it: the new sign-in method is called **Vault reader**. It never opens the 1Password app and never asks for approval. AB#24333
- Agents and other programs on that server cannot use the vault's token, only ask the reader for single fields.
- References to it use the IDs of the vault and the item. CodeShip refuses a reference to another vault before it is saved.
