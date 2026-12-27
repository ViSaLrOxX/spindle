# Third-party components

The bundled Go executables include the Go runtime and standard library, `golang.org/x/net`, `golang.org/x/text`, and Cascadia. Their license notices are in `licenses/`.

The optional renderer installs Playwright Core 1.66.1 from the exact `package-lock.json`. Its upstream package is Apache-2.0 licensed; the package isn't bundled here. Spindle uses a separately installed Chrome or Chromium executable, whose own terms apply. Neither Chrome nor Chromium is bundled.

Blood Browser and Web Platform Tests are comparison inputs, not parts of Spindle. The release includes the benchmark and test runners but not Blood binaries, WPT source files, or public HTML captures.
