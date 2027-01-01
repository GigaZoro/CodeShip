## 2027-01-01 — A test that lists source files must say so

- Some tests read a whole folder of source files while they run, and `vp run check:changed` did not know it.
  A change in such a folder could pass the check, land and then fail the test on `main`.
  The lint rule `t3code/require-test-input-for-listed-folders` now refuses such a test until it names the folder in a `// @test-input` line.
  It found 26 such files, which now run for every change they look at.
- A test in a folder whose name has brackets, such as `[...locale]`, is selected for the files it names too.
- Five of these scans stood in slow test files and are now small files of their own, so a change runs the scan and not the slow tests beside it. (AB#15396)
