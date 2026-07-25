# Feather Video

This glossary names the concepts used when Feather Video transforms selected videos and presents the resulting output for review.

## Video processing

**VideoProcessing**:
The act of transforming a selected video by compression or AI upscaling.
_Avoid_: Compression, encoder pipeline

**Processing run**:
A single execution of VideoProcessing for one selected video, including its progress and outcome.
_Avoid_: Batch job, task

**Processing result**:
The output produced by a processing run while it is awaiting, or has completed, the user's save or discard decision.
_Avoid_: Temporary file, export
