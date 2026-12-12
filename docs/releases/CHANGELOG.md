# Changelog

## 0.1.10

- Add a persistent Brazilian Portuguese and English language setting, and update the author and acknowledgment credits.
- Queue local analyses and restore queued work when the app restarts.
- Use experimental ResNet-50 D with a learned localizer for new local Open Field analyses. Improve synchronized anatomical landmarks and contour previews.
- Keep the Open Field result tabs disabled until a result is available.
- Document local-analysis benchmarks for Open Field, Forced Swim, and Radial Arm Maze.

## 0.1.9

- Add comparisons and graph exports from the selected experiments' summaries. Offer the main measurements for each protocol and keep tracking diagnostics in the experiment results.
- Flag camera movement, interrupted tracking, and missing detections in completed local processing runs.
- Summarize the selected run in Open Field, Forced Swim, and Radial Arm Maze. Infer arm geometry when possible and allow review of suggested reward removals.

## 0.1.8

- Add experimental Wistar Lab V1 anatomy for local Open Field and Radial Arm Maze runs. Download and verify the ONNX weights on demand.
- Select the local inference backend and batch size using a comparison with CPU predictions. Keep estimated orientation in the video legend.
- Limit Open Field detection to the calibrated enclosure and break trajectories at rejected boxes.
- Adapt Wistar detector batches to Colab GPU throughput and prepare frames in parallel on the CPU.
- Place the five main Open Field metrics before the analysis information and update the rearing counts from the selected run and saved review history.

## Documentation after the 0.1.7 publication

- Add the confirmed version DOI, publication date, official DOI badge and final
  citation to the README, CFF, scientific documentation, institutional website
  and application About page.
- Distinguish archived source version 0.1.7 from the available 0.1.6 installers
  and the running application version. Preserve DOI-free `.zenodo.json` metadata
  for automatic DOI assignment in future releases.
- Update `main` only; the published tag and deposited source are unchanged. No
  additional software release is created for these documentation changes.

## 0.1.7 — 2026-11-27

Scientific source release: [10.5281/zenodo.24612625](https://doi.org/10.5281/zenodo.24612625).
The desktop installers currently available remain at 0.1.6.

- Add synchronized GitHub/Zenodo software citation metadata, the scientific
  description, confirmed author affiliations, and Gabriel Silva Santos's ORCID.
- Adopt Apache License 2.0 for the project with rights-holder authorization
  confirmed by the maintainer; preserve separate terms for external components,
  model weights, datasets, and institutional marks.
- Document inference/training dependencies, model identities and integrity
  checks, external license restrictions, and remaining archival requirements.
- Inventory development diagnostics and study-specific evidence for archival
  review; keep 62 approved study files local and remove them from Git tracking
  with individual ignore rules. Preserve original application images, icons,
  synthetic examples, training code and methodological documentation.
- Synchronize application manifests at version 0.1.7. Public download fallback
  links continue to use the previously verified 0.1.6 installers until new
  installers are published and verified.

This source release is separate from neural checkpoints, experimental datasets
and installers. It does not introduce scientific validation or a newly
trained rearing classifier. The
annotation/training infrastructure and experimental protocol limitations are
described in the scientific metadata and technical documentation.

The source archive's file selection is recorded in
[the source review](v0.1.7-source-review.md). The 62 local-only files
are absent from new Git trees and source archives; their local copies and public
history are preserved. The approved source release is published on GitHub and Zenodo.

The earlier release notes available in this repository are preserved in
[docs/releases/v0.1.5.md](v0.1.5.md). A complete historical changelog
has not been reconstructed.
