## 2026-12-25 — A missing issue says where it was looked for

- When an agent asks for an issue number that the project's GitHub repository does not have, it now gets "GitHub could not find the requested issue" with the repository that was asked, and the advice to pass the full link for an issue kept elsewhere. Before, it got "The GitHub issue request failed" and tried again.
- A link that names the wrong Azure DevOps project now answers with the project that holds the work item and its correct link.
