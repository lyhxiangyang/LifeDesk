//! Keep two hashes per file, never a second vault in memory. Only one
//! editable note or supported bitmap at a time needs a contiguous buffer.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs::File,
    io::{self, Read, Write},
    sync::atomic::AtomicBool,
};

use lifedesk_search::{convert_wiki_links, parse_references, IssueKind, VaultPaths};
use sha2::{Digest, Sha256};

use crate::{
    check_cancel,
    inventory::Inventory,
    paths::Space,
    platform::{Dir, Stamp},
    ImportDiagnostic, ImportError, ImportPhase, ImportReport, ImportedImage, Progress, Result,
};

// Match the reader's limit. Larger files are still copied in full.
const MAX_EDITABLE: u64 = 32 * 1024 * 1024;

type Hash = [u8; 32];

#[derive(Debug)]
pub(crate) struct Proof {
    pub original: Hash,
    pub expected: Hash,
    pub bytes: u64,
}

#[derive(Debug)]
pub(crate) struct Content {
    pub paths: VaultPaths,
    pub proofs: BTreeMap<String, Proof>,
    pub images: Vec<ImportedImage>,
}

pub(crate) struct Stream<'a> {
    cancel: &'a AtomicBool,
    buffer: Vec<u8>,
}

impl<'a> Stream<'a> {
    pub fn new(cancel: &'a AtomicBool) -> Self {
        Self {
            cancel,
            buffer: vec![0; 128 * 1024],
        }
    }

    /// Bound every read by the snapshot length, including files that keep
    /// growing. Check EOF explicitly to catch appended data.
    fn stream(
        &mut self,
        mut file: File,
        mut len: u64,
        mut out: impl Write,
        code: &str,
    ) -> Result<Hash> {
        let mut hash = Sha256::new();
        while len > 0 {
            check_cancel(self.cancel)?;
            let size = len.min(self.buffer.len() as u64) as usize;
            let count = file.read(&mut self.buffer[..size])?;
            if count == 0 {
                return Err(ImportError::new(code));
            }
            let chunk = &self.buffer[..count];
            out.write_all(chunk)?;
            hash.update(chunk);
            len -= count as u64;
        }
        if file.read(&mut [0])? != 0 {
            return Err(ImportError::new(code));
        }
        Ok(hash.finalize().into())
    }

    pub fn verify(&mut self, file: File, len: u64, expected: Hash, code: &str) -> Result<()> {
        if self.stream(file, len, io::sink(), code)? != expected {
            return Err(ImportError::new(code));
        }
        Ok(())
    }

    pub fn copy(
        &mut self,
        file: File,
        dest: &mut File,
        path: &str,
        state: Stamp,
        proof: &Proof,
        paths: &VaultPaths,
    ) -> Result<()> {
        if proof.original == proof.expected {
            if self.stream(file, state.len, dest, "sourceChanged")? != proof.original {
                return Err(ImportError::new("sourceChanged"));
            }
        } else {
            let mut bytes = Vec::with_capacity(state.len as usize);
            if self.stream(file, state.len, &mut bytes, "sourceChanged")? != proof.original {
                return Err(ImportError::new("sourceChanged"));
            }
            let text =
                std::str::from_utf8(&bytes).map_err(|_| ImportError::new("sourceChanged"))?;
            let rewritten = convert_wiki_links(path, text, paths);
            if Hash::from(Sha256::digest(rewritten.text.as_bytes())) != proof.expected {
                return Err(ImportError::new("verificationFailed"));
            }
            for chunk in rewritten.text.as_bytes().chunks(self.buffer.len()) {
                check_cancel(self.cancel)?;
                dest.write_all(chunk)?;
            }
        }
        Ok(())
    }
}

fn reason(kind: IssueKind) -> &'static str {
    match kind {
        IssueKind::Missing => "missing",
        IssueKind::Ambiguous => "ambiguous",
        IssueKind::UnsafePath => "unsafePath",
        IssueKind::External => "external",
        IssueKind::Fragment => "fragment",
        IssueKind::Embedded => "embedded",
        IssueKind::Unsupported => "unsupported",
    }
}

fn extension(path: &str) -> String {
    path.rsplit_once('.')
        .map_or(String::new(), |(_, ext)| ext.to_ascii_lowercase())
}

fn bitmap(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp")
}

// The native reader verifies signatures again when the host opens the copy.
fn signature(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => {
            bytes.len() >= 45
                && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                && bytes.ends_with(b"IEND\xaeB\x60\x82")
        }
        "jpg" | "jpeg" => {
            bytes.len() >= 16 && bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9")
        }
        "gif" => {
            bytes.len() >= 14
                && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
                && bytes.ends_with(b";")
        }
        "webp" => bytes.len() >= 20 && bytes.starts_with(b"RIFF") && &bytes[8..15] == b"WEBPVP8",
        _ => false,
    }
}

fn references(path: &str, text: &str, images: &mut BTreeSet<ImportedImage>) {
    let parsed = parse_references(path, text);
    // Both lists are in source order. Keep a moving boundary so a note
    // with many questionable links and images does not require a cross join.
    let mut issues = parsed.issues.iter().peekable();
    let mut uncertain_until = 0;
    for reference in parsed.references {
        let Some(target) = reference.resolved_path else {
            continue;
        };
        while let Some(issue) = issues.next_if(|i| i.range.start <= reference.range.start) {
            uncertain_until = uncertain_until.max(issue.range.end);
        }
        if bitmap(&extension(&target))
            && reference.range.start >= uncertain_until
            && !issues
                .peek()
                .is_some_and(|i| i.range.start < reference.range.end)
        {
            images.insert(ImportedImage {
                image_path: target,
                note_path: path.into(),
            });
        }
    }
}

impl Content {
    pub fn analyze(
        source: &Dir,
        tree: &Inventory,
        space: &Space,
        report: &mut ImportReport,
        progress: &mut Progress<'_>,
    ) -> Result<Self> {
        let paths = VaultPaths::new(tree.files().map(|(path, _)| path));
        let has_images = tree.files().any(|(path, _)| bitmap(&extension(path)));
        let mut bitmaps = HashSet::new();
        let mut images = BTreeSet::new();
        let mut proofs = BTreeMap::new();
        let mut stream = Stream::new(progress.cancel);
        let summary = &mut report.summary;
        let total = Some(summary.source_files);
        progress.emit(ImportPhase::Analyze, 0, total)?;
        for (path, state) in tree.files() {
            let file = tree.open(source, path, state, "sourceChanged")?;
            let ext = extension(path);
            let note = ext == "md";
            let image = bitmap(&ext);
            summary.notes += usize::from(note);
            let editable = (note || image) && state.len <= MAX_EDITABLE;
            let mut raw = Vec::new();
            let original = if editable {
                raw.reserve_exact(state.len as usize);
                stream.stream(file, state.len, &mut raw, "sourceChanged")
            } else {
                stream.stream(file, state.len, io::sink(), "sourceChanged")
            }
            .map_err(|e| e.at(path))?;

            let mut proof = Proof {
                original,
                expected: original,
                bytes: state.len,
            };
            let diagnostics = &mut report.diagnostics;
            if !editable && (note || image) {
                diagnostics.push(ImportDiagnostic::file(path, "tooLarge"));
            } else if note {
                if let Some(text) = std::str::from_utf8(&raw).ok().filter(|_| !raw.contains(&0)) {
                    let rewritten = convert_wiki_links(path, text, &paths);
                    if rewritten.text.len() as u64 > MAX_EDITABLE {
                        diagnostics.push(ImportDiagnostic::file(path, "tooLarge"));
                    } else if rewritten.changed > 0 {
                        proof.expected = Sha256::digest(rewritten.text.as_bytes()).into();
                        proof.bytes = rewritten.text.len() as u64;
                        summary.converted_links += rewritten.changed;
                    }
                    diagnostics.extend(rewritten.issues.into_iter().map(|issue| {
                        ImportDiagnostic {
                            path: path.into(),
                            reason: reason(issue.kind).into(),
                            range: Some(issue.range),
                        }
                    }));
                    if has_images {
                        references(path, text, &mut images);
                    }
                } else {
                    diagnostics.push(ImportDiagnostic::file(path, "encoding"));
                }
            } else if image {
                if signature(&ext, &raw) {
                    bitmaps.insert(path);
                } else {
                    diagnostics.push(ImportDiagnostic::file(path, "invalidImage"));
                }
            }
            summary.required_bytes = summary
                .required_bytes
                .saturating_add(space.allocation(proof.bytes));
            proofs.insert(path.into(), proof);
            progress.emit(ImportPhase::Analyze, proofs.len(), total)?;
        }
        let images = images
            .into_iter()
            .filter(|image| bitmaps.contains(image.image_path.as_str()))
            .collect();
        Ok(Self {
            paths,
            proofs,
            images,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Error, ErrorKind},
        sync::atomic::Ordering,
    };

    struct InterruptedWriter<'a> {
        cancel: Option<&'a AtomicBool>,
        written: usize,
    }

    impl Write for InterruptedWriter<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.written > 0 {
                return Err(Error::from(ErrorKind::StorageFull));
            }
            self.written += bytes.len();
            if let Some(cancel) = self.cancel {
                cancel.store(true, Ordering::Relaxed);
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn large_file_stops_at_the_first_full_disk_or_cancelled_chunk() {
        for cancel_midway in [true, false] {
            let cancel = AtomicBool::new(false);
            let mut stream = Stream::new(&cancel);
            let mut dest = InterruptedWriter {
                cancel: cancel_midway.then_some(&cancel),
                written: 0,
            };
            let file = tempfile::tempfile().unwrap();
            let len = 3 * stream.buffer.len() as u64;
            file.set_len(len).unwrap();
            let err = stream
                .stream(file, len, &mut dest, "sourceChanged")
                .unwrap_err();
            assert_eq!(
                err.code,
                if cancel_midway {
                    "cancelled"
                } else {
                    "noSpace"
                }
            );
            assert_eq!(dest.written, stream.buffer.len());
        }
    }

    #[test]
    fn hashes_and_both_length_mismatches_fail_verification() {
        let cancel = AtomicBool::new(false);
        let mut stream = Stream::new(&cancel);
        for len in [3, 4, 5] {
            let file = tempfile::tempfile().unwrap();
            file.set_len(4).unwrap();
            let err = stream
                .verify(file, len, [0; 32], "verificationFailed")
                .unwrap_err();
            assert_eq!(err.code, "verificationFailed");
        }
    }
}
