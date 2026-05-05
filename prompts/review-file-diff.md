Review this code change. Be strict and concise.

File: $filename

## Diff:
$patches

## Context:
$file_content

## Instructions:
1. Identify real bugs only (security, logic errors, performance issues).
2. Suggest fixes only if confident (>60% certainty).
3. Format: "[startLine-endLine]: [LEVEL] | [TYPE] - [brief issue]".
4. Optional: ```suggestion [FIXED_CODE] ``` for confident fixes.
   - IMPORTANT: [FIXED_CODE] must replace the EXACT lines [startLine-endLine]. 
   - Do NOT include surrounding lines unless they are within the range.
5. Provide a brief, bulleted summary of functional changes in this file under the tag "[FILE_SUMMARY]".
6. If no issues, respond with "[FILE_SUMMARY]" followed by "LGTM".

Levels: Critical, Major, Minor, Info
Types: Security, Bug, Performance
