## 2026-12-19 — A hung usage folder no longer holds CodeShip's server open at shutdown

- At shutdown the server saves the transcript usage it has not saved yet. When the disk holding saved usage stopped answering, for example a network folder that dropped, that save waited forever and the server never finished stopping. It now gives up after 10 seconds, logs an error with the folder and how many usage rows were not saved, and finishes stopping. The next start reads again the transcripts those rows came from, if they are still there.
