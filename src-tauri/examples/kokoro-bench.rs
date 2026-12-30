//! Measurement harness for the bundled read-aloud voice.
//!
//! This is a development tool, not part of the app. It answers one question
//! before the engine is chosen: on this machine, how long does Kokoro-82M take
//! to produce the first audio frame for a short, medium and long reply, and how
//! much memory and CPU does it cost?
//!
//! Two candidates are measured on the same weights, tokens and lexicon, so the
//! difference is the runtime, not the model:
//!
//! - `ort`: Cottage's own ONNX Runtime session (`ort`, the dependency the OCR
//!   path already links) driving the model directly. Cottage builds the tokens
//!   from `tokens.txt` and `lexicon-us-en.txt`, so no GPL text front end is
//!   involved. This is the path `src-tauri/src/tts.rs` implements.
//! - `sherpa`: `sherpa-onnx`'s offline TTS wrapper around the same file. It is
//!   built only for this harness, gated on the `tts-bench` feature, because the
//!   shipped app does not link it.
//!
//! Run it from `src-tauri/` after the provider script:
//!
//! ```text
//! bash scripts/provide-kokoro-model.sh
//! cargo run --release --example kokoro-bench --features tts-bench -- --engine ort
//! cargo run --release --example kokoro-bench --features tts-bench -- --engine sherpa
//! ```
//!
//! `ort` is a `load-dynamic` build, so the run needs `ORT_DYLIB_PATH` or the
//! library beside the executable; `scripts/run-with-desktop-onnxruntime.sh`
//! supplies the first.
//!
//! No audio is written anywhere: the samples are measured and dropped.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The three reply lengths the budget is set against, exactly 6, 15 and 40
/// words. They read like answers rather than word salad, because phoneme count
/// and punctuation drive synthesis time as much as word count does.
const SENTENCES: [(&str, &str); 3] = [
    ("6 words", "Your files are ready to open."),
    (
        "15 words",
        "The reply from the assistant is ready and every citation points at a local file.",
    ),
    (
        "40 words",
        "The reply you asked for is ready and it cites four files from the open workspace so each \
         claim in the answer can be checked in place and the summary at the end names the sources \
         it used in order.",
    ),
];

/// The gate from the brief: first audio frame for the 15-word sentence.
const FIRST_FRAME_GATE_MS: f64 = 400.0;

/// One realistic reply, five segments, as the read-aloud splitter produces it:
/// a short opening clause, three medium sentences and a short close. Word
/// counts vary so the synthesis times differ, which is the whole reason the
/// one-ahead rule shows a pause.
const REPLY_SEGMENTS: [&str; 5] = [
    "Your files are ready to open.",
    "The reply from the assistant is ready and every citation points at a local file.",
    "I found four documents in the workspace that answer the question you asked.",
    "The summary below names each source so you can check every claim in place.",
    "Tell me if you want the longer version with the full quotes included.",
];

/// The other reply a voice assistant actually speaks: short clauses, where a
/// synthesis run is proportionally larger against the audio it produces. This
/// is the case the one-ahead rule is believed to gap on, so it is measured
/// beside the mixed reply.
const SHORT_REPLY: [&str; 6] = [
    "Got it.",
    "The build finished and every test passed.",
    "I opened the four files you mentioned.",
    "Here is what changed.",
    "The summary is at the top.",
    "Tell me if you want the full diff.",
];

fn main() {
    let mut engine = "ort".to_string();
    let mut model_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("models/kokoro");
    let mut single: Option<String> = None;
    let mut pipeline = false;
    let mut stream = false;
    let mut workers: Option<usize> = None;
    let mut reply = "mixed".to_string();
    let mut per_session: Option<usize> = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--engine" => engine = args.next().unwrap_or_default(),
            "--model-dir" => model_dir = PathBuf::from(args.next().unwrap_or_default()),
            // One sentence instead of the fixed three, for the chunk sweep: a
            // long reply is spoken in chunks, and the first chunk is what the
            // user hears first.
            "--text" => single = args.next(),
            // The pipeline table: per-segment synthesis time and the silence a
            // listener hears under the one-ahead rule and under a pool of
            // `--workers` sessions.
            "--pipeline" => pipeline = true,
            // The streaming table: one speech job per reply, fed as its
            // sentences arrive, against one call per sentence.
            "--stream" => stream = true,
            "--workers" => workers = args.next().and_then(|value| value.parse().ok()),
            "--reply" => reply = args.next().unwrap_or_default(),
            "--threads-per-session" => {
                per_session = args.next().and_then(|value| value.parse().ok())
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
    }

    if stream {
        let segments: &[&str] = match reply.as_str() {
            "mixed" => &REPLY_SEGMENTS,
            "short" => &SHORT_REPLY,
            other => {
                eprintln!("unknown reply {other}: expected mixed or short");
                std::process::exit(2);
            }
        };
        measure_stream(&model_dir, per_session, segments);
        return;
    }

    if pipeline {
        let segments: &[&str] = match reply.as_str() {
            "mixed" => &REPLY_SEGMENTS,
            "short" => &SHORT_REPLY,
            other => {
                eprintln!("unknown reply {other}: expected mixed or short");
                std::process::exit(2);
            }
        };
        measure_pipeline(&model_dir, workers, per_session, segments);
        return;
    }

    let loaded = Instant::now();
    let mut contender: Box<dyn Contender> = match engine.as_str() {
        "ort" => Box::new(ort_engine(&model_dir).unwrap_or_else(|error| fail(error))),
        #[cfg(feature = "tts-bench")]
        "sherpa" => Box::new(sherpa_engine(&model_dir).unwrap_or_else(|error| fail(error))),
        other => {
            eprintln!("unknown engine {other}: expected ort or sherpa");
            std::process::exit(2);
        }
    };
    let load_ms = elapsed_ms(loaded.elapsed());
    let after_load = usage();

    println!("engine: {}", contender.name());
    println!("model: {}", model_dir.display());
    println!("load: {load_ms:.0} ms");
    println!(
        "after load: peak RSS {:.0} MB, cpu {:.2} s",
        bytes_to_mb(after_load.max_rss),
        after_load.cpu.as_secs_f64()
    );
    println!();
    println!(
        "| sentence | audio (ms) | first audio (ms) | synth (ms) | RTF | peak RSS (MB) | CPU (s) |"
    );
    println!("| --- | --- | --- | --- | --- | --- | --- |");

    if let Some(text) = single {
        let _ = contender
            .synthesize(&text)
            .unwrap_or_else(|error| fail(error));
        let before = usage();
        let result = contender
            .synthesize(&text)
            .unwrap_or_else(|error| fail(error));
        let after = usage();
        println!(
            "| {} words | {:.0} | {:.0} | {:.0} | {:.2} | {:.0} | {:.2} |",
            text.split_whitespace().count(),
            result.seconds * 1000.0,
            elapsed_ms(result.first_audio),
            elapsed_ms(result.synth),
            result.synth.as_secs_f64() / result.seconds,
            bytes_to_mb(after.max_rss.max(before.max_rss)),
            (after.cpu - before.cpu).as_secs_f64()
        );
        return;
    }

    let mut gate_ms = None;
    for (label, text) in SENTENCES {
        // One warm-up pass, so the first measured run is not paying for a cold
        // memory mapping of the freshly verified weights.
        let _ = contender
            .synthesize(text)
            .unwrap_or_else(|error| fail(error));

        let before = usage();
        let result = contender
            .synthesize(text)
            .unwrap_or_else(|error| fail(error));
        let after = usage();

        let audio_ms = result.seconds * 1000.0;
        let rtf = result.synth.as_secs_f64() / result.seconds;
        println!(
            "| {label} | {audio_ms:.0} | {:.0} | {:.0} | {rtf:.2} | {:.0} | {:.2} |",
            elapsed_ms(result.first_audio),
            elapsed_ms(result.synth),
            bytes_to_mb(after.max_rss.max(before.max_rss)),
            (after.cpu - before.cpu).as_secs_f64()
        );

        if label == "15 words" {
            gate_ms = Some(elapsed_ms(result.first_audio));
        }
    }

    println!();
    match gate_ms {
        Some(ms) if ms < FIRST_FRAME_GATE_MS => println!(
            "gate: {ms:.0} ms to the first frame for 15 words, under the {FIRST_FRAME_GATE_MS:.0} ms budget"
        ),
        Some(ms) => println!(
            "gate: {ms:.0} ms to the first frame for 15 words, OVER the {FIRST_FRAME_GATE_MS:.0} ms budget"
        ),
        None => {}
    }
}

fn fail(message: String) -> ! {
    eprintln!("{message}");
    std::process::exit(1);
}

// --- The pipeline table ---

/// One segment as measured: how long it took to synthesise, how long its audio
/// lasts, and when its PCM was ready for the queue.
struct SegmentPass<'a> {
    text: &'a str,
    synth: Duration,
    audio: Duration,
    ready: Duration,
}

impl SegmentPass<'_> {
    fn rtf(&self) -> f64 {
        self.synth.as_secs_f64() / self.audio.as_secs_f64()
    }
}

/// Measures the two schedules the read-aloud pipeline could run:
///
/// - *one ahead*, today's rule: synthesise segment *i+1* only after *i* is
///   queued, so *i+1* is ready one synthesis after *i* was queued. A gap opens
///   whenever that synthesis outlasts *i*'s audio.
/// - *pool*, `workers` sessions: every segment is dispatched as soon as a
///   worker frees, and each completion is timed, so the playback timeline is
///   built from measured instants rather than from an assumed speed-up.
///
/// The gap a listener hears is `max(0, ready[i] - play_end[i-1])`: playback of
/// *i* starts when its PCM is ready or when *i-1* ends, whichever is later.
fn measure_pipeline(
    model_dir: &Path,
    workers: Option<usize>,
    per_session: Option<usize>,
    segments: &[&str],
) {
    init_ort().unwrap_or_else(|error| fail(error));
    let cores = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4);
    let workers = workers
        .unwrap_or_else(|| cores.min(3))
        .clamp(1, segments.len());

    // --- one session, one segment at a time (today) ---
    let mut engine = load_ort_engine(model_dir, cores).unwrap_or_else(|error| fail(error));
    // One warm-up pass: the first run after mapping the weights is not the
    // steady state a reply sees.
    for text in segments {
        let _ = engine.synthesize(text).unwrap_or_else(|error| fail(error));
    }
    let mut measured: Vec<(Duration, Duration)> = Vec::new();
    let seq_started = Instant::now();
    let mut synth_total = Duration::ZERO;
    for text in segments {
        let result = engine.synthesize(text).unwrap_or_else(|error| fail(error));
        synth_total += result.synth;
        measured.push((result.synth, Duration::from_secs_f64(result.seconds)));
    }
    let sequential_wall = seq_started.elapsed();

    // Under the one-ahead rule segment i is queued when i-1's synthesis ends,
    // so its ready instant is the running sum of synthesis times. The measured
    // pass gives those times; the ready instants are rebuilt from the rule,
    // which is the thing being measured.
    let mut one_ahead = Vec::with_capacity(segments.len());
    let mut queued = Duration::ZERO;
    for (index, text) in segments.iter().enumerate() {
        let (synth, audio) = measured[index];
        queued += synth;
        one_ahead.push(SegmentPass {
            text,
            synth,
            audio,
            ready: queued,
        });
    }

    // --- a pool of sessions, every completion timed ---
    let threads = per_session.unwrap_or((cores / workers).max(1));
    let mut pool: Vec<OrtEngine> = Vec::with_capacity(workers);
    for _ in 0..workers {
        pool.push(load_ort_engine(model_dir, threads).unwrap_or_else(|error| fail(error)));
    }
    // Warm every session: a pool whose second worker is cold would pay the
    // mapping cost inside the measured reply.
    for engine in pool.iter_mut() {
        for text in segments {
            let _ = engine.synthesize(text).unwrap_or_else(|error| fail(error));
        }
    }

    let dispatch = Instant::now();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let completed: std::sync::Mutex<Vec<(usize, Duration, Duration, Duration)>> =
        std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for mut engine in pool {
            let next = &next;
            let completed = &completed;
            scope.spawn(move || loop {
                let index = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let Some(text) = segments.get(index) else {
                    break;
                };
                let result = match engine.synthesize(text) {
                    Ok(result) => result,
                    Err(error) => fail(error),
                };
                completed
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push((
                        index,
                        dispatch.elapsed(),
                        result.synth,
                        Duration::from_secs_f64(result.seconds),
                    ));
            });
        }
    });
    let parallel_wall = dispatch.elapsed();

    let mut parallel: Vec<SegmentPass> = completed
        .into_inner()
        .unwrap_or_else(|error| error.into_inner())
        .into_iter()
        .map(|(index, ready, synth, audio)| SegmentPass {
            text: segments[index],
            synth,
            audio,
            ready,
        })
        .collect();
    parallel.sort_by_key(|segment| {
        segments
            .iter()
            .position(|text| std::ptr::eq(*text, segment.text))
            .unwrap_or(0)
    });

    report(
        "one ahead (one session)",
        &one_ahead,
        synth_total,
        sequential_wall,
    );
    println!();
    report(
        &format!("pool of {workers} sessions, {threads} threads each"),
        &parallel,
        synth_total,
        parallel_wall,
    );
}

/// Measures one streaming speech job per reply against one `speech_speak` call
/// per sentence.
///
/// * Before: every sentence is its own call. The loop waits for the previous
///   sentence to finish playing before it asks for the next one, so its first
///   segment is synthesised from cold at that boundary. The gap before sentence
///   *i* is exactly *i*'s synthesis time.
/// * After: the reply is opened once. Sentence 0 is synthesised on the
///   full-core lead session (the first word must not be slower than today), and
///   the look-ahead sessions synthesise the rest while that audio plays. Ready
///   instants are measured, not assumed.
///
/// The three numbers the bar is set on: first-word latency, the longest gap
/// between consecutive sentences, and the time from the first token (the
/// dispatch instant) to the last spoken word.
fn measure_stream(model_dir: &Path, per_session: Option<usize>, segments: &[&str]) {
    init_ort().unwrap_or_else(|error| fail(error));
    let cores = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4);

    // --- before: one call per sentence, each with a cold first segment ---
    let mut engine = load_ort_engine(model_dir, cores).unwrap_or_else(|error| fail(error));
    // A warm-up pass, so the first measured sentence is not paying the weights'
    // mapping cost; the cold start being measured is the synthesis itself.
    for text in segments {
        let _ = engine.synthesize(text).unwrap_or_else(|error| fail(error));
    }
    let mut before = Vec::with_capacity(segments.len());
    let mut clock = Duration::ZERO;
    for text in segments {
        let result = engine.synthesize(text).unwrap_or_else(|error| fail(error));
        let audio = Duration::from_secs_f64(result.seconds);
        // The synthesis starts when the previous sentence's audio ends.
        let ready = clock + result.synth;
        before.push(SegmentPass {
            text,
            synth: result.synth,
            audio,
            ready,
        });
        clock = ready + audio;
    }
    print_stream("one call per sentence (before)", &before, clock);

    // --- after: one job per reply, lead session plus look-ahead ---
    let workers = 2;
    let threads = per_session.unwrap_or((cores / workers).max(1));
    let mut lead = load_ort_engine(model_dir, cores).unwrap_or_else(|error| fail(error));
    let mut pool: Vec<OrtEngine> = Vec::with_capacity(workers);
    for _ in 0..workers {
        pool.push(load_ort_engine(model_dir, threads).unwrap_or_else(|error| fail(error)));
    }
    // Warm every session, so the measured reply is the steady state.
    for text in segments {
        let _ = lead.synthesize(text).unwrap_or_else(|error| fail(error));
        for engine in pool.iter_mut() {
            let _ = engine.synthesize(text).unwrap_or_else(|error| fail(error));
        }
    }

    let dispatch = Instant::now();
    // Sentence 0 on the lead: this is the first word's latency.
    let first = lead
        .synthesize(segments[0])
        .unwrap_or_else(|error| fail(error));
    let first_ready = dispatch.elapsed();

    // The look-ahead sessions take the rest as soon as the reply has them. They
    // run concurrently with the lead, exactly as the job dispatches them while
    // the first sentence is still being synthesised and played.
    let completed: std::sync::Mutex<Vec<(usize, Duration, Duration, Duration)>> =
        std::sync::Mutex::new(Vec::new());
    let next = std::sync::atomic::AtomicUsize::new(1);
    std::thread::scope(|scope| {
        for mut engine in pool {
            let completed = &completed;
            let next = &next;
            scope.spawn(move || loop {
                // Any free session takes the next sentence, as the job's
                // look-ahead workers do. A fixed stride would make one slow
                // sentence block a whole lane.
                let index = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let Some(text) = segments.get(index) else {
                    break;
                };
                let result = match engine.synthesize(text) {
                    Ok(result) => result,
                    Err(error) => fail(error),
                };
                completed
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push((
                        index,
                        dispatch.elapsed(),
                        result.synth,
                        Duration::from_secs_f64(result.seconds),
                    ));
            });
        }
    });
    let mut after: Vec<SegmentPass> = completed
        .into_inner()
        .unwrap_or_else(|error| error.into_inner())
        .into_iter()
        .map(|(index, ready, synth, audio)| SegmentPass {
            text: segments[index],
            synth,
            audio,
            ready,
        })
        .collect();
    after.push(SegmentPass {
        text: segments[0],
        synth: first_ready,
        audio: Duration::from_secs_f64(first.seconds),
        ready: first_ready,
    });
    after.sort_by_key(|segment| {
        segments
            .iter()
            .position(|text| std::ptr::eq(*text, segment.text))
            .unwrap_or(0)
    });
    let (_, playback) = timeline(&after);
    print_stream("one job per reply (after)", &after, playback);
}

/// The streaming table and the three numbers the bar names.
fn print_stream(label: &str, passes: &[SegmentPass], total: Duration) {
    let (gaps, play_end) = timeline(passes);
    println!("## {label}");
    println!();
    println!("| segment | chars | synth (ms) | audio (ms) | RTF | ready (ms) | gap before (ms) |");
    println!("| --- | --- | --- | --- | --- | --- | --- |");
    for (index, segment) in passes.iter().enumerate() {
        println!(
            "| {} `{}` | {} | {:.0} | {:.0} | {:.2} | {:.0} | {:.0} |",
            index + 1,
            segment.text,
            segment.text.chars().count(),
            elapsed_ms(segment.synth),
            elapsed_ms(segment.audio),
            segment.rtf(),
            elapsed_ms(segment.ready),
            gaps.get(index).copied().unwrap_or_default() as f64
        );
    }
    let longest = gaps.iter().copied().max().unwrap_or(0);
    println!();
    println!(
        "first word: {:.0} ms; longest gap: {} ms; first token to last spoken word: {:.0} ms",
        passes
            .first()
            .map(|segment| elapsed_ms(segment.ready))
            .unwrap_or_default(),
        longest,
        elapsed_ms(play_end.max(total))
    );
    println!();
}

fn report(label: &str, passes: &[SegmentPass], synth_total: Duration, wall: Duration) {
    let (gaps, playback) = timeline(passes);
    println!("## {label}");
    println!();
    println!("| segment | chars | synth (ms) | audio (ms) | RTF | ready (ms) | gap before (ms) |");
    println!("| --- | --- | --- | --- | --- | --- | --- |");
    for (index, segment) in passes.iter().enumerate() {
        println!(
            "| {} `{}` | {} | {:.0} | {:.0} | {:.2} | {:.0} | {:.0} |",
            index + 1,
            segment.text,
            segment.text.chars().count(),
            elapsed_ms(segment.synth),
            elapsed_ms(segment.audio),
            segment.rtf(),
            elapsed_ms(segment.ready),
            gaps.get(index).copied().unwrap_or_default() as f64
        );
    }
    let total_gap: u64 = gaps.iter().sum();
    let longest = gaps.iter().copied().max().unwrap_or(0);
    println!();
    println!(
        "synthesis wall: {:.0} ms (sum of segments {:.0} ms); playback wall: {:.0} ms; silence between segments: {} ms across {} boundaries; longest gap: {} ms",
        elapsed_ms(wall),
        elapsed_ms(synth_total),
        elapsed_ms(playback),
        total_gap,
        gaps.len().saturating_sub(1),
        longest
    );
    println!();
}

/// Builds the play timeline from the measured ready instants.
///
/// `ready[i]` is when segment *i*'s PCM existed. Playback of *i* begins when
/// that PCM is ready and the previous segment has finished, so a gap is exactly
/// the wait when it is not ready in time.
fn timeline(passes: &[SegmentPass]) -> (Vec<u64>, Duration) {
    let mut gaps: Vec<u64> = Vec::with_capacity(passes.len());
    let Some(first) = passes.first() else {
        return (gaps, Duration::ZERO);
    };
    let mut play_end = first.ready + first.audio;
    gaps.push(0);
    for segment in &passes[1..] {
        let start = segment.ready.max(play_end);
        gaps.push(start.saturating_sub(play_end).as_millis() as u64);
        play_end = start + segment.audio;
    }
    (gaps, play_end)
}

/// One synthesis run: when the first sample existed, when the last one did,
/// and how long the audio is.
struct Synthesis {
    first_audio: Duration,
    synth: Duration,
    seconds: f64,
}

/// A candidate engine. Both produce mono f32 PCM at the model's own rate.
trait Contender {
    fn name(&self) -> &'static str;
    fn synthesize(&mut self, text: &str) -> Result<Synthesis, String>;
}

fn elapsed_ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn bytes_to_mb(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

/// Peak resident set and CPU time of this process. `ru_maxrss` is a peak, not
/// a snapshot, which is why a single read after a run is enough.
fn usage() -> Usage {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // Safety: `getrusage` fills the struct it is given and the buffer is sized
    // for exactly that struct.
    let filled = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } == 0;
    if !filled {
        return Usage {
            cpu: Duration::ZERO,
            max_rss: 0,
        };
    }
    // Safety: `getrusage` returned success, so the value is initialised.
    let usage = unsafe { usage.assume_init() };
    let seconds = |time: libc::timeval| {
        Duration::from_secs(time.tv_sec.max(0) as u64)
            + Duration::from_micros(time.tv_usec.max(0) as u64)
    };
    Usage {
        cpu: seconds(usage.ru_utime) + seconds(usage.ru_stime),
        // macOS reports bytes; Linux reports kilobytes. Both are normalised
        // here so a table from either machine is comparable.
        max_rss: if cfg!(target_os = "macos") {
            usage.ru_maxrss as u64
        } else {
            usage.ru_maxrss as u64 * 1024
        },
    }
}

struct Usage {
    cpu: Duration,
    max_rss: u64,
}

// --- Cottage's own ONNX Runtime session ---

/// Kokoro's phoneme vocabulary and its word-to-phoneme table, loaded once.
///
/// This is the front end `src/tts.rs` ships. It is deliberately a table lookup
/// rather than a phonemiser: the release's lexicon already holds the
/// pronunciations, and a table cannot add a GPL dependency.
struct FrontEnd {
    tokens: HashMap<String, i64>,
    lexicon: HashMap<String, Vec<String>>,
    space: Option<i64>,
}

impl FrontEnd {
    fn load(model_dir: &Path) -> Result<Self, String> {
        let tokens = std::fs::read_to_string(model_dir.join("tokens.txt"))
            .map_err(|error| format!("cannot read tokens.txt: {error}"))?;
        let tokens: HashMap<String, i64> = tokens
            .lines()
            .filter_map(|line| {
                let (token, id) = line.rsplit_once(' ')?;
                Some((token.to_string(), id.parse().ok()?))
            })
            .collect();

        if !tokens.contains_key(" ") {
            return Err("tokens.txt has no space token".into());
        }

        let lexicon = std::fs::read_to_string(model_dir.join("lexicon-us-en.txt"))
            .map_err(|error| format!("cannot read lexicon-us-en.txt: {error}"))?;
        let lexicon: HashMap<String, Vec<String>> = lexicon
            .lines()
            .filter_map(|line| {
                let mut parts = line.split(' ');
                let word = parts.next()?.to_lowercase();
                let phonemes: Vec<String> = parts.map(str::to_string).collect();
                if phonemes.is_empty() {
                    return None;
                }
                Some((word, phonemes))
            })
            .collect();

        let space = tokens.get(" ").copied();
        Ok(Self {
            tokens,
            lexicon,
            space,
        })
    }

    /// Pad token, then the phonemes of each word separated by a space token.
    ///
    /// A word the lexicon does not hold is spelled letter by letter through the
    /// single-letter entries, which is what the reference front end does for an
    /// out-of-vocabulary word. A missing letter is skipped rather than spoken as
    /// a guess.
    fn ids(&self, text: &str) -> Vec<i64> {
        let mut ids = vec![0_i64];
        for word in text.split_whitespace() {
            let word: String = word
                .chars()
                .filter(|character| character.is_alphanumeric() || *character == '\'')
                .collect::<String>()
                .to_lowercase();
            if word.is_empty() {
                continue;
            }
            let phonemes = match self.lexicon.get(&word) {
                Some(phonemes) => phonemes.clone(),
                None => word
                    .chars()
                    .filter_map(|letter| self.lexicon.get(&letter.to_string()))
                    .flatten()
                    .cloned()
                    .collect(),
            };
            for phoneme in phonemes {
                if let Some(id) = self.tokens.get(&phoneme) {
                    ids.push(*id);
                }
            }
            if let Some(space) = self.space {
                ids.push(space);
            }
        }
        ids.push(0);
        ids
    }
}

struct OrtEngine {
    session: ort::session::Session,
    front_end: FrontEnd,
    /// One style row per token count: all 103 speakers' rows are in one file.
    voices: Vec<f32>,
}

fn ort_engine(model_dir: &Path) -> Result<OrtEngine, String> {
    init_ort()?;
    load_ort_engine(
        model_dir,
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(4),
    )
}

/// Initialises the runtime once per process. A second `commit` is an error in
/// this `ort` version, so the pool loads every session after one call.
fn init_ort() -> Result<(), String> {
    let library = std::env::var("ORT_DYLIB_PATH").unwrap_or_default();
    let builder = if library.is_empty() {
        ort::init().commit()
    } else {
        ort::init_from(&library)
            .map_err(|error| format!("cannot load ONNX Runtime from {library}: {error}"))?
            .commit()
    };
    if !builder {
        return Err("ONNX Runtime was already initialised elsewhere".into());
    }
    Ok(())
}

/// A session over the same verified weights. `threads` is this session's intra
/// thread count; a pool divides the cores between its sessions at the call
/// site, and one session takes them all.
fn load_ort_engine(model_dir: &Path, threads: usize) -> Result<OrtEngine, String> {
    let session = ort::session::Session::builder()
        .map_err(|error| format!("cannot build a session: {error}"))?
        .with_intra_threads(threads)
        .map_err(|error| format!("cannot size the session's threads: {error}"))?
        .commit_from_file(model_dir.join("model.onnx"))
        .map_err(|error| format!("cannot load model.onnx: {error}"))?;

    let voices = std::fs::read(model_dir.join("voices.bin"))
        .map_err(|error| format!("cannot read voices.bin: {error}"))?;
    let voices: Vec<f32> = voices
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
        .collect();

    Ok(OrtEngine {
        session,
        front_end: FrontEnd::load(model_dir)?,
        voices,
    })
}

impl Contender for OrtEngine {
    fn name(&self) -> &'static str {
        "ort (Cottage session, own lexicon front end)"
    }

    fn synthesize(&mut self, text: &str) -> Result<Synthesis, String> {
        let started = Instant::now();
        let ids = self.front_end.ids(text);
        let length = ids.len() as i64;

        // The style row is chosen by token count, capped at the last row the
        // file holds, exactly as the reference model does.
        let row = (length as usize).min(509);
        let style: Vec<f32> = self.voices[row * 256..(row + 1) * 256].to_vec();

        let tokens = ort::value::Tensor::from_array(([1_i64, length], ids))
            .map_err(|error| format!("cannot build the token tensor: {error}"))?;
        let style = ort::value::Tensor::from_array(([1_i64, 256], style))
            .map_err(|error| format!("cannot build the style tensor: {error}"))?;
        let speed = ort::value::Tensor::from_array(([1_i64], vec![1.0_f32]))
            .map_err(|error| format!("cannot build the speed tensor: {error}"))?;

        let outputs = self
            .session
            .run(ort::inputs! [
                "tokens" => tokens,
                "style" => style,
                "speed" => speed,
            ])
            .map_err(|error| format!("the model refused the run: {error}"))?;

        let (_, samples) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|error| format!("cannot read the audio tensor: {error}"))?;
        // A non-streaming model hands over the whole utterance at once, so the
        // first frame exists exactly when the run returns. That is the number
        // the 400 ms gate is measured against, not a smaller synthetic one.
        let first_audio = started.elapsed();
        Ok(Synthesis {
            first_audio,
            synth: started.elapsed(),
            seconds: samples.len() as f64 / sample_rate() as f64,
        })
    }
}

/// Kokoro's output rate. The wrapper reports it; the bare session does not, and
/// the model card pins it at 24 kHz.
fn sample_rate() -> u32 {
    24_000
}

// --- sherpa-onnx, harness only ---

#[cfg(feature = "tts-bench")]
struct SherpaEngine {
    tts: sherpa_onnx::OfflineTts,
}

#[cfg(feature = "tts-bench")]
fn sherpa_engine(model_dir: &Path) -> Result<SherpaEngine, String> {
    use sherpa_onnx::{OfflineTtsConfig, OfflineTtsKokoroModelConfig, OfflineTtsModelConfig};

    let path = |name: &str| Some(model_dir.join(name).display().to_string());
    let config = OfflineTtsConfig {
        model: OfflineTtsModelConfig {
            kokoro: OfflineTtsKokoroModelConfig {
                model: path("model.onnx"),
                voices: path("voices.bin"),
                tokens: path("tokens.txt"),
                lexicon: path("lexicon-us-en.txt"),
                length_scale: 1.0,
                ..Default::default()
            },
            num_threads: 2,
            ..Default::default()
        },
        ..Default::default()
    };

    let tts = sherpa_onnx::OfflineTts::create(&config)
        .ok_or_else(|| "sherpa-onnx refused the Kokoro config".to_string())?;
    Ok(SherpaEngine { tts })
}

#[cfg(feature = "tts-bench")]
impl Contender for SherpaEngine {
    fn name(&self) -> &'static str {
        "sherpa-onnx 2.0.3 (offline TTS wrapper)"
    }

    fn synthesize(&mut self, text: &str) -> Result<Synthesis, String> {
        let started = Instant::now();
        // The callback runs as samples are produced, so it is the honest "first
        // audio frame" instant.
        let mut first_audio = None;
        let mut produced = 0_usize;
        let audio = self
            .tts
            .generate_with_config(
                text,
                &sherpa_onnx::GenerationConfig::default(),
                Some(move |samples: &[f32], _progress: f32| {
                    if first_audio.is_none() && !samples.is_empty() {
                        first_audio = Some(started.elapsed());
                    }
                    produced += samples.len();
                    true
                }),
            )
            .ok_or_else(|| "sherpa-onnx produced no audio".to_string())?;

        let seconds = audio.samples().len() as f64 / f64::from(audio.sample_rate());
        let _ = produced;
        Ok(Synthesis {
            first_audio: first_audio.unwrap_or_else(|| started.elapsed()),
            synth: started.elapsed(),
            seconds,
        })
    }
}
