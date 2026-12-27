#!/usr/bin/env python3
"""Count DOM API names used by the corpus fixtures and by the shim.

A name is counted once per file that mentions it, so the figure is how much of
the corpus reaches for an API, not how often it is called. It scopes a smaller
DOM library: anything the corpus and the shim both ignore is a candidate to
leave out, and anything heavily used has to be there.
"""
import collections
import json
import pathlib
import re
import sys

APIS = """querySelector querySelectorAll getElementById getElementsByTagName
getElementsByClassName getElementsByName createElement createTextNode
createDocumentFragment appendChild insertBefore removeChild replaceChild
setAttribute getAttribute removeAttribute hasAttribute toggleAttribute
closest matches contains addEventListener removeEventListener dispatchEvent
click focus blur submit reset getBoundingClientRect getClientRects
scrollIntoView scrollTo scrollBy append prepend remove replaceWith after before
insertAdjacentHTML insertAdjacentElement cloneNode dataset classList style
innerHTML outerHTML textContent innerText nodeValue childNodes children
firstChild lastChild nextSibling previousSibling parentNode parentElement
firstElementChild lastElementChild nextElementSibling previousElementSibling
offsetWidth offsetHeight offsetTop offsetLeft clientWidth clientHeight
clientTop clientLeft scrollWidth scrollHeight scrollTop scrollLeft value
checked selectedIndex selectedOptions options disabled hidden id className
href src alt title name type tagName nodeType localName ownerDocument
getComputedStyle requestAnimationFrame setTimeout setInterval queueMicrotask
fetch FormData URLSearchParams localStorage sessionStorage history location
crypto performance MutationObserver IntersectionObserver ResizeObserver
CustomEvent KeyboardEvent MouseEvent Event FileReader Blob File URL btoa atob
encodeURIComponent decodeURIComponent JSON Promise canvas getContext
toDataURL createObjectURL revokeObjectURL Audio Image Option Text Comment
DocumentFragment Range getSelection insertRow insertCell deleteRow deleteCell
rows cells tBodies tHead tFoot caption colSpan rowSpan cellIndex rowIndex
createRange compareDocumentPosition normalize importNode isConnected
template content selectedOptions defaultSelected defaultValue defaultChecked""".split()


def scan(paths, root):
    counts = collections.Counter()
    for path in paths:
        text = path.read_text(errors="ignore")
        for api in APIS:
            if re.search(r"\b" + re.escape(api) + r"\b", text):
                counts[api] += 1
    return counts


def main():
    root = pathlib.Path(__file__).resolve().parent.parent
    fixtures = sorted((root / "lab-native" / "pages").glob("*.html"))
    fixture_counts = scan(fixtures, root)
    shim_counts = scan([root / "lab-native" / "js" / "shim.js"], root)
    report = {
        "fixtures": len(fixtures),
        "apis_tracked": len(APIS),
        "used_by_fixtures": len(fixture_counts),
        "used_by_shim": len(shim_counts),
        "used_by_neither": sorted(set(APIS) - set(fixture_counts) - set(shim_counts)),
        "fixture_counts": dict(fixture_counts.most_common()),
        "shim_counts": dict(shim_counts.most_common()),
    }
    out = root / "measurements" / "api-census.json"
    out.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({k: report[k] for k in ("fixtures", "apis_tracked", "used_by_fixtures", "used_by_shim")}))
    print("unused by both:", len(report["used_by_neither"]))


if __name__ == "__main__":
    main()
