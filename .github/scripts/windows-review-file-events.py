"""Print only file operations on the failed test workspace, with a bounded log."""
import csv
import pathlib
import sys
from collections import Counter, deque

root = pathlib.Path(sys.argv[2]).read_text().strip().casefold()
recent = deque(maxlen=150)
process_counts = Counter()
with open(sys.argv[1], newline="", encoding="utf-8-sig", errors="replace") as trace:
    for event in csv.DictReader(trace):
        path = event.get("Path", "").casefold()
        if path != root and not path.startswith(root + "\\"):
            continue
        process_counts[event.get("Process Name", "")] += 1
        if path == root:
            recent.append(tuple(event.get(key) for key in ("Time of Day", "Process Name", "PID", "Operation", "Result")))

print("Processes observed on failed workspace (inclusive of children):", process_counts)
print("Last file operations on the failed directory itself:")
for row in recent:
    print(*row, sep=" | ")
