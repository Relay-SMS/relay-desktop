//! Call-scoped echo cancellation for Bluetooth HFP calls (Linux only).
//!
//! The problem: on a speaker call, the far end hears their own voice
//! coming back through the laptop mic. The SCO audio never enters
//! this process (PipeWire owns it end to end — see `hfp.rs`), so the
//! cancellation has to happen inside PipeWire, not in our code.
//!
//! The mechanism (researched 2026-11-18 — the short version is here
//! so the choice survives):
//!
//! * PipeWire's `libpipewire-module-echo-cancel` creates a virtual
//!   sink + source pair: the sink is the far-end reference (what the
//!   other person says), the source is the mic with that reference
//!   subtracted (WebRTC AEC — `aec/libspa-aec-webrtc`, the module's
//!   default and only backend). The SCO stream flows through the
//!   virtual nodes, and the echo is gone before the mic reaches the
//!   phone.
//! * The module CANNOT be loaded into the running daemon with
//!   `pw-cli load-module` — that loads into pw-cli's own local
//!   instance only (the pw-cli manpage is explicit: "It is not
//!   possible in PipeWire to load modules in another instance").
//!   The runtime path is `pactl load-module module-echo-cancel`
//!   through pipewire-pulse, which wraps the native module. No
//!   config file, no daemon restart, no root — load at call start,
//!   unload at call end.
//! * Routing: WirePlumber links the SCO nodes to the CURRENT default
//!   sink/source when the call activates (and since 0.4.8 it
//!   auto-switches to echo-cancel nodes when the module loads, if
//!   no other default is configured). We set the defaults to the
//!   virtual nodes explicitly at call start — before SCO activates
//!   — so the SCO stream lands on them, and restore the saved
//!   defaults at call end.
//! * Nothing here needs installing: on Arch,
//!   `webrtc-audio-processing-1` is a runtime dependency of
//!   `pipewire-audio` (required by `pipewire-pulse`), `pactl` ships
//!   in `libpulse` (required by `pipewire-pulse`), and `pw-dump`
//!   ships in `pipewire`. A stock Arch PipeWire desktop has
//!   everything. (One quality caveat: Arch's pipewire links the
//!   legacy webrtc-audio-processing v1, not the newer AEC3 v2 — the
//!   cancellation works, just less aggressively under hard
//!   conditions.)
//!
//! Fail-soft everywhere: every step may fail (no pipewire-pulse, no
//! pactl, module load refused, defaults unset) and a failure just
//! means `aec: false` in `hfp_status` — the call still works, and
//! the UI shows the headset note for that call only. The session is
//! scoped to one call: engage on the call-start transition, verify
//! once the call is active, disengage on the ended transition, and
//! clean up any stale module at app start (a crash mid-call must
//! not leave the user's defaults pointed at our virtual nodes).
//!
//! The `monitor.mode` variant (reference from the default sink's
//! monitor ports, no virtual sink) would be less invasive — only
//! the default SOURCE would switch — but it exists only in the
//! native module's config-file options, not in pipewire-pulse's
//! `module-echo-cancel` (its manpage lists no such option), so the
//! runtime path uses the sink + source pair and switches both
//! defaults for the call's duration.

use std::collections::HashMap;
use std::process::Command;
use std::thread;
use std::time::Duration;

/// The virtual nodes' names — distinctive so they never collide
/// with a user's own echo-cancel setup (and so the stale cleanup
/// can find exactly our module).
pub const AEC_SOURCE_NAME: &str = "relay-echo-cancel-source";
pub const AEC_SINK_NAME: &str = "relay-echo-cancel-sink";

/// How long to wait for the virtual nodes to appear after the
/// module loads (they are created asynchronously).
const NODE_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const NODE_WAIT_POLL: Duration = Duration::from_millis(100);

/// Link-check retries: the SCO nodes appear a moment after the
/// call goes active, so an inconclusive check (no SCO nodes yet)
/// retries on the next monitor ticks before giving up.
const MAX_VERIFY_ATTEMPTS: u8 = 5;

/// One call's AEC session: the loaded module, the defaults to
/// restore, and the verification state. `verified` is `None` until
/// the link check runs (it can only run once SCO is up), `Some(true)`
/// once the SCO stream is confirmed routed through the virtual
/// nodes, `Some(false)` when the check positively found the SCO
/// stream bypassing them. `mic_source` is the PipeWire node the
/// virtual source masters from (`None` = the default source — the
/// module's own choice when no pick was given or it didn't resolve).
pub struct AecSession {
    module_index: u32,
    prev_sink: Option<String>,
    prev_source: Option<String>,
    verified: Option<bool>,
    verify_attempts: u8,
    mic_source: Option<String>,
}

impl AecSession {
    /// The PipeWire node the call's mic captures from, when the
    /// picked mic resolved to one (`None` = the default source).
    pub fn mic_source(&self) -> Option<&str> {
        self.mic_source.as_deref()
    }
    /// Whether echo cancellation is in effect for this call: the
    /// session exists and the link check has not disproven it. An
    /// unverified session still counts — the setup (module loaded,
    /// defaults switched) is strong evidence, and the check only
    /// downgrades on a positive finding.
    pub fn active(&self) -> bool {
        self.verified != Some(false)
    }

    /// Whether the link check should run on this tick: unverified
    /// and under the retry budget.
    pub fn needs_verify(&self) -> bool {
        self.verified.is_none() && self.verify_attempts < MAX_VERIFY_ATTEMPTS
    }

    /// Record one link-check run. A conclusive result (`Some`)
    /// settles the session; an inconclusive one (`None`) just
    /// consumes a retry.
    pub fn note_verify_attempt(&mut self, result: Option<bool>) {
        self.verify_attempts += 1;
        if result.is_some() {
            self.verified = result;
        }
    }
}

/// Run one CLI command, capturing stdout. `Err` on spawn failure,
/// non-zero exit, or non-UTF-8 output — the caller treats every
/// failure the same (fail soft).
pub(crate) fn run(cmd: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(cmd)
        .args(args)
        .output()
        .map_err(|e| format!("cannot run {cmd}: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "{cmd} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    String::from_utf8(output.stdout).map_err(|_| format!("{cmd} returned non-UTF-8 output"))
}

/// The current default sink/source names, from `pactl info`
/// ("Default Sink: ..." / "Default Source: ..."). `None` when a
/// side has no default (no device) or the query fails — the caller
/// treats a missing default as "nothing to restore".
pub(crate) fn current_defaults() -> (Option<String>, Option<String>) {
    match run("pactl", &["info"]) {
        Ok(info) => parse_pactl_info(&info),
        Err(_) => (None, None),
    }
}

fn parse_pactl_info(info: &str) -> (Option<String>, Option<String>) {
    let mut sink = None;
    let mut source = None;
    for line in info.lines() {
        if let Some(name) = line.strip_prefix("Default Sink: ") {
            let name = name.trim();
            if !name.is_empty() {
                sink = Some(name.to_string());
            }
        } else if let Some(name) = line.strip_prefix("Default Source: ") {
            let name = name.trim();
            if !name.is_empty() {
                source = Some(name.to_string());
            }
        }
    }
    (sink, source)
}

/// The module index from `pactl load-module`'s stdout (just the
/// number), or `None` when the output does not parse.
fn parse_module_index(stdout: &str) -> Option<u32> {
    stdout.trim().parse::<u32>().ok()
}

/// Whether a node name appears in `pactl list short sources|sinks`
/// output (whitespace-separated, name in the second column).
fn short_list_has(output: &str, name: &str) -> bool {
    output
        .lines()
        .any(|line| line.split_whitespace().nth(1) == Some(name))
}

/// Engage echo cancellation for one call: save the current
/// defaults, load `module-echo-cancel` (WebRTC AEC), wait for the
/// virtual nodes, and switch the defaults to them. On any failure
/// the partial setup is rolled back (defaults restored, module
/// unloaded) and the error returned — the caller reports
/// `aec: false` and the call goes on without cancellation.
///
/// `mic_name` is the mic the user picked (the cpal device name from
/// the picker, `None` = never picked / "system default"). The module
/// masters from the DEFAULT source unless told otherwise — and the
/// default may be a different device entirely (an empty USB adapter
/// input while the picked mic sits idle), which silenced calls with
/// no visible sign. So a pick is resolved to its PipeWire node
/// (`resolve_source_node`) and passed as `source_master`: the
/// echo-cancelled source then captures from the picked mic. A pick
/// that doesn't resolve (unplugged, renamed) falls back to the
/// default source — never a failed call. The SPEAKER side stays on
/// the default sink (no `sink_master`): the speaker path works, and
/// the volume sync mirrors the default sink's volume.
///
/// Blocking: runs `pactl` several times (~100–500 ms total). The
/// caller runs it on a blocking thread, never on the async runtime.
pub fn engage(mic_name: Option<&str>) -> Result<AecSession, String> {
    let (prev_sink, prev_source) = current_defaults();
    let mic_source = mic_name
        .filter(|name| !name.is_empty())
        .and_then(resolve_source_node);
    let index = load_module(mic_source.as_deref())?;
    let session = AecSession {
        module_index: index,
        prev_sink,
        prev_source,
        verified: None,
        verify_attempts: 0,
        mic_source,
    };
    if !wait_for_nodes() {
        unload_module(index);
        return Err("the echo-cancel nodes did not appear".to_string());
    }
    if let Err(e) = set_defaults(AEC_SINK_NAME, AEC_SOURCE_NAME) {
        restore_defaults(&session);
        unload_module(index);
        return Err(e);
    }
    Ok(session)
}

/// Load the echo-cancel module via pipewire-pulse. The names are
/// ours (see `AEC_SOURCE_NAME`); the descriptions are space-free
/// so no quoting survives into the server's argument parser;
/// `aec_method=webrtc` is explicit (it is also the default).
/// `source_master` pins the mic the virtual source captures from
/// (`None` = the default source, the module's own choice).
/// Returns the module index `pactl` prints on success.
fn load_module(source_master: Option<&str>) -> Result<u32, String> {
    let source_arg = format!("source_name={AEC_SOURCE_NAME}");
    let sink_arg = format!("sink_name={AEC_SINK_NAME}");
    let master_arg = source_master.map(|node| format!("source_master={node}"));
    let mut args: Vec<&str> = vec![
        "load-module",
        "module-echo-cancel",
        &source_arg,
        &sink_arg,
        "source_properties=device.description=Relay-Echo-Cancelled-Mic",
        "sink_properties=device.description=Relay-Echo-Cancel-Reference",
        "aec_method=webrtc",
    ];
    if let Some(master) = &master_arg {
        args.push(master);
    }
    let stdout = run("pactl", &args)?;
    parse_module_index(&stdout)
        .ok_or_else(|| "pactl load-module returned no module index".to_string())
}

/// Resolve a picked mic (the picker's cpal device name, e.g.
/// "WebMic HD Pro Analog Stereo") to its PipeWire source node name
/// (`alsa_input.…`), for `source_master`. The match is tiered (see
/// `find_source_node`): the cpal name and the PipeWire Description
/// need not be spelled identically. `None` when the mic isn't in
/// the source list (unplugged, renamed) or the query fails — the
/// caller falls back to the default source.
pub(crate) fn resolve_source_node(mic_name: &str) -> Option<String> {
    let output = run("pactl", &["list", "sources"]).ok()?;
    let sources = parse_pactl_sources(&output);
    find_source_node(&sources, mic_name)
}

/// The sink half of `resolve_source_node`: a stored speaker pick
/// (a cpal name from before the PipeWire enumeration, or a node
/// name) to its PipeWire sink node. Same tiered match — a sink's
/// Description carries its card name the same way a source's does
/// (sinks have no `.monitor` nodes; the filter in
/// `find_source_node` is harmless there).
pub(crate) fn resolve_sink_node(speaker_name: &str) -> Option<String> {
    let output = run("pactl", &["list", "sinks"]).ok()?;
    let sinks = parse_pactl_nodes(&output, "Sink #");
    find_source_node(&sinks, speaker_name)
}

/// Parse `pactl list sources` into (node name, description) pairs,
/// one per source block. Lines are tab-indented; a block starts at
/// `Source #N` and carries `Name:` and `Description:` lines. A block
/// missing either is skipped.
fn parse_pactl_sources(output: &str) -> Vec<(String, String)> {
    parse_pactl_nodes(output, "Source #")
}

/// The block parser behind `parse_pactl_sources`, generalized over
/// the block header — `pactl list sinks` has the same shape
/// (`Sink #N` blocks with `Name:`/`Description:` lines), so the
/// device enumeration shares it.
pub(crate) fn parse_pactl_nodes(output: &str, header: &str) -> Vec<(String, String)> {
    let mut sources = Vec::new();
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut flush = |name: &mut Option<String>,
                     description: &mut Option<String>| {
        if let (Some(name), Some(description)) = (name.take(), description.take())
        {
            sources.push((name, description));
        }
    };
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with(header) {
            flush(&mut name, &mut description);
        } else if let Some(value) = trimmed.strip_prefix("Name: ") {
            name = Some(value.trim().to_string());
        } else if let Some(value) = trimmed.strip_prefix("Description: ") {
            description = Some(value.trim().to_string());
        }
    }
    flush(&mut name, &mut description);
    sources
}

/// Find the node for a picked mic. The pick is the picker's cpal
/// device name and the Description is the same card's PipeWire
/// description — but the two need not be spelled identically (the
/// Description often adds the profile: "WebMic HD Pro" vs "WebMic
/// HD Pro Analog Stereo"). So the match tiers down: exact
/// Description, exact node name, then a normalized containment
/// match (lowercased, non-alphanumerics stripped) against the
/// Description and the node name, in either direction. A pick that
/// normalizes to nothing matches nothing, and an empty normalized
/// Description or node name never matches (every string contains
/// the empty string).
///
/// Monitor sources (`.monitor` nodes) are excluded from EVERY tier:
/// a monitor is an output's loopback — it captures what is PLAYED
/// to that output, not what its mic hears — and its Description
/// contains the card's name ("Monitor of WebMic HD Pro Analog
/// Stereo"), so the containment tier matched one before the real
/// input (pactl lists it first) and the call mastered from silence:
/// nothing plays through the WebMic's speaker side, so the far end
/// heard nothing while every other step (pick delivery, engage,
/// SCO routing) was fine. A monitor is never a mic.
fn find_source_node(sources: &[(String, String)], mic_name: &str) -> Option<String> {
    let sources: Vec<&(String, String)> = sources
        .iter()
        .filter(|(name, _)| !name.ends_with(".monitor"))
        .collect();
    sources
        .iter()
        .find(|(_, description)| description == mic_name)
        .map(|(name, _)| name.clone())
        .or_else(|| {
            sources
                .iter()
                .find(|(name, _)| name == mic_name)
                .map(|(name, _)| name.clone())
        })
        .or_else(|| {
            let pick = normalize_device_name(mic_name);
            if pick.is_empty() {
                return None;
            }
            sources
                .iter()
                .find(|(name, description)| {
                    let desc = normalize_device_name(description);
                    let node = normalize_device_name(name);
                    (!desc.is_empty()
                        && (desc.contains(&pick) || pick.contains(&desc)))
                        || (!node.is_empty() && node.contains(&pick))
                })
                .map(|(name, _)| name.clone())
        })
}

/// Normalize a device name for fuzzy matching: lowercase, only
/// ASCII alphanumerics kept ("WebMic HD Pro" -> "webmichdpro").
fn normalize_device_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Wait for both virtual nodes to appear in the graph (the module
/// creates them asynchronously). Polls `pactl list short` — cheap,
/// local IPC — until both names show or the timeout expires.
fn wait_for_nodes() -> bool {
    let mut waited = Duration::ZERO;
    while waited < NODE_WAIT_TIMEOUT {
        let sources = run("pactl", &["list", "short", "sources"]);
        let sinks = run("pactl", &["list", "short", "sinks"]);
        if let (Ok(sources), Ok(sinks)) = (sources, sinks) {
            if short_list_has(&sources, AEC_SOURCE_NAME)
                && short_list_has(&sinks, AEC_SINK_NAME)
            {
                return true;
            }
        }
        thread::sleep(NODE_WAIT_POLL);
        waited += NODE_WAIT_POLL;
    }
    false
}

/// Point the defaults at the echo-cancel nodes. Both must succeed
/// — a half-switched call would cancel nothing (the mic would
/// still feed the phone raw) while looking switched.
fn set_defaults(sink: &str, source: &str) -> Result<(), String> {
    run("pactl", &["set-default-sink", sink])?;
    run("pactl", &["set-default-source", source])?;
    Ok(())
}

/// Restore the saved defaults — but only on a side the call still
/// owns: if the current default is no longer our virtual node, the
/// user (or WirePlumber, on a device change) moved it mid-call and
/// restoring the old value would yank their audio back. Best
/// effort; every failure is swallowed — the call is over, and the
/// worst case is WirePlumber picking a fallback when the module
/// unloads.
fn restore_defaults(session: &AecSession) {
    let (current_sink, current_source) = current_defaults();
    if current_sink.as_deref() == Some(AEC_SINK_NAME) {
        if let Some(prev) = &session.prev_sink {
            let _ = run("pactl", &["set-default-sink", prev]);
        }
    }
    if current_source.as_deref() == Some(AEC_SOURCE_NAME) {
        if let Some(prev) = &session.prev_source {
            let _ = run("pactl", &["set-default-source", prev]);
        }
    }
}

/// End the session: restore the defaults, then unload the module
/// (restore first, so the defaults never point at a dead node).
/// Best effort — never errors.
pub fn disengage(session: AecSession) {
    restore_defaults(&session);
    unload_module(session.module_index);
}

fn unload_module(index: u32) {
    let index = index.to_string();
    let _ = run("pactl", &["unload-module", &index]);
}

/// Whether the SCO stream is actually routed through the virtual
/// nodes, from a `pw-dump` of the live graph:
///
/// * `Some(true)` — the AEC source feeds a Bluetooth output node
///   AND a Bluetooth input node feeds the AEC sink: both directions
///   run through the canceller.
/// * `Some(false)` — the SCO nodes are up and positively linked
///   around the canceller (or the AEC nodes are gone while SCO is
///   up): echo is NOT being cancelled.
/// * `None` — inconclusive (no SCO nodes yet — the transport has
///   not activated — or the dump could not be read): the caller
///   retries on a later tick and keeps reporting the setup result
///   meanwhile.
///
/// Bluetooth nodes are matched by the `bluez_input.` /
/// `bluez_output.` name prefix, excluding A2DP nodes (`.a2dp-`) —
/// a phone in HFP mode shows the headset profile, not A2DP.
///
/// Blocking: runs `pw-dump` (one full graph dump). The caller runs
/// it on a blocking thread, once per call plus bounded retries.
pub fn verify_links() -> Option<bool> {
    let dump = run("pw-dump", &[]).ok()?;
    let value: serde_json::Value = serde_json::from_str(&dump).ok()?;
    check_links(&value)
}

fn check_links(dump: &serde_json::Value) -> Option<bool> {
    let objects = dump.as_array()?;
    // Node id -> name, for every node in the graph.
    let mut names: HashMap<u32, &str> = HashMap::new();
    // (output node, input node) for every link in the graph.
    let mut links: Vec<(u32, u32)> = Vec::new();
    for obj in objects {
        let kind = obj.get("type").and_then(|t| t.as_str());
        if kind == Some("PipeWire:Interface:Node") {
            let id = obj.get("id").and_then(|i| i.as_u64());
            let name = obj
                .get("info")
                .and_then(|i| i.get("props"))
                .and_then(|p| p.get("node.name"))
                .and_then(|n| n.as_str());
            if let (Some(id), Some(name)) = (id, name) {
                names.insert(id as u32, name);
            }
        } else if kind == Some("PipeWire:Interface:Link") {
            let info = obj.get("info");
            let out = info
                .and_then(|i| i.get("output-node-id"))
                .and_then(|v| v.as_u64());
            let input = info
                .and_then(|i| i.get("input-node-id"))
                .and_then(|v| v.as_u64());
            if let (Some(out), Some(input)) = (out, input) {
                links.push((out as u32, input as u32));
            }
        }
    }
    let mut aec_source = None;
    let mut aec_sink = None;
    let mut bluez_inputs: Vec<u32> = Vec::new();
    let mut bluez_outputs: Vec<u32> = Vec::new();
    for (id, name) in &names {
        if *name == AEC_SOURCE_NAME {
            aec_source = Some(*id);
        } else if *name == AEC_SINK_NAME {
            aec_sink = Some(*id);
        } else if name.starts_with("bluez_input.") && !name.contains(".a2dp-") {
            bluez_inputs.push(*id);
        } else if name.starts_with("bluez_output.") && !name.contains(".a2dp-") {
            bluez_outputs.push(*id);
        }
    }
    if bluez_inputs.is_empty() && bluez_outputs.is_empty() {
        return None; // SCO not up yet — retry later.
    }
    let (Some(aec_source), Some(aec_sink)) = (aec_source, aec_sink) else {
        return Some(false); // SCO is up but our nodes are gone.
    };
    let mic_ok = bluez_outputs
        .iter()
        .any(|out| links.contains(&(aec_source, *out)));
    let speaker_ok = bluez_inputs
        .iter()
        .any(|input| links.contains(&(*input, aec_sink)));
    if mic_ok && speaker_ok {
        return Some(true);
    }
    // Positively bypassed? The SCO nodes are linked to something
    // that is not our virtual nodes.
    let mic_elsewhere = bluez_outputs.iter().any(|out| {
        links.iter().any(|(from, to)| to == out && *from != aec_source)
    });
    let speaker_elsewhere = bluez_inputs.iter().any(|input| {
        links
            .iter()
            .any(|(from, to)| from == input && *to != aec_sink)
    });
    if mic_elsewhere || speaker_elsewhere {
        return Some(false);
    }
    None // Links not established yet — retry later.
}

/// Unload any of OUR echo-cancel modules left behind by an
/// earlier run (a crash mid-call leaves the module loaded and the
/// defaults pointed at its nodes). Runs once at app start, before
/// the first call. Only modules whose arguments name our source
/// are touched — a user's own echo-cancel setup is never unloaded.
/// Best effort; failures are swallowed. The defaults are left
/// alone: once the module is gone, WirePlumber falls back to a
/// real device on its own.
pub fn cleanup_stale() {
    let Ok(list) = run("pactl", &["list", "short", "modules"]) else {
        return;
    };
    for index in stale_module_indices(&list) {
        unload_module(index);
    }
}

/// The indices of `module-echo-cancel` entries in `pactl list
/// short modules` output whose arguments name our source node.
/// Short format is tab-separated: index, name, arguments.
fn stale_module_indices(list: &str) -> Vec<u32> {
    let mut out = Vec::new();
    for line in list.lines() {
        let mut fields = line.split('\t');
        let Some(index) = fields.next().and_then(|f| f.trim().parse::<u32>().ok()) else {
            continue;
        };
        let Some(name) = fields.next() else {
            continue;
        };
        let Some(args) = fields.next() else {
            continue;
        };
        if name.trim() == "module-echo-cancel" && args.contains(AEC_SOURCE_NAME) {
            out.push(index);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: u32, name: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "type": "PipeWire:Interface:Node",
            "info": { "props": { "node.name": name } },
        })
    }

    fn link(output_node: u32, input_node: u32) -> serde_json::Value {
        serde_json::json!({
            "id": 900 + output_node,
            "type": "PipeWire:Interface:Link",
            "info": {
                "output-node-id": output_node,
                "output-port-id": 0,
                "input-node-id": input_node,
                "input-port-id": 0,
            },
        })
    }

    #[test]
    fn pactl_info_parses_both_defaults() {
        let info = "Server String: /run/user/1000/pulse/native\n\
             Default Sink: alsa_output.pci-0000_00_1f.3.analog-stereo\n\
             Default Source: alsa_input.pci-0000_00_1f.3.analog-stereo\n";
        assert_eq!(
            parse_pactl_info(info),
            (
                Some("alsa_output.pci-0000_00_1f.3.analog-stereo".to_string()),
                Some("alsa_input.pci-0000_00_1f.3.analog-stereo".to_string()),
            )
        );
    }

    #[test]
    fn pactl_info_missing_defaults_read_as_none() {
        assert_eq!(parse_pactl_info("Server String: x\n"), (None, None));
        // An empty default is no default, not an empty name to
        // restore later.
        assert_eq!(
            parse_pactl_info("Default Sink: \nDefault Source: \n"),
            (None, None)
        );
    }

    #[test]
    fn module_index_parses_a_bare_number() {
        assert_eq!(parse_module_index("24\n"), Some(24));
        assert_eq!(parse_module_index("0"), Some(0));
        assert_eq!(parse_module_index("not a number"), None);
        assert_eq!(parse_module_index(""), None);
    }

    #[test]
    fn short_list_finds_names_in_the_second_column() {
        let sources = "0\talsa_input.pci-0000_00_1f.3.analog-stereo\tmodule-alsa-card.c\n\
             1\trelay-echo-cancel-source\tmodule-echo-cancel.c\n";
        assert!(short_list_has(sources, AEC_SOURCE_NAME));
        assert!(!short_list_has(sources, AEC_SINK_NAME));
        assert!(!short_list_has("", AEC_SOURCE_NAME));
    }

    #[test]
    fn stale_modules_found_only_by_our_name() {
        let list = "0\tmodule-device-restore\t\n\
             24\tmodule-echo-cancel\tsource_name=relay-echo-cancel-source sink_name=relay-echo-cancel-sink aec_method=webrtc\n\
             25\tmodule-echo-cancel\tsource_name=someone-elses-mic sink_name=someone-elses-ref\n\
             26\tmodule-loopback\tsource=foo\n";
        assert_eq!(stale_module_indices(list), vec![24]);
        assert!(stale_module_indices("").is_empty());
    }

    #[test]
    fn links_verified_when_both_directions_route_through_aec() {
        let dump = serde_json::json!([
            node(41, AEC_SOURCE_NAME),
            node(42, AEC_SINK_NAME),
            node(55, "bluez_input.64_A2_F9_B8_21_94.headset-head-unit"),
            node(56, "bluez_output.64_A2_F9_B8_21_94.headset-head-unit"),
            node(60, "alsa_input.pci-0000_00_1f.3.analog-stereo"),
            node(61, "alsa_output.pci-0000_00_1f.3.analog-stereo"),
            link(55, 42),
            link(41, 56),
        ]);
        assert_eq!(check_links(&dump), Some(true));
    }

    #[test]
    fn links_rejected_when_sco_bypasses_aec() {
        // The SCO nodes are linked straight to the real mic and
        // speakers — the canceller is loaded but idle.
        let dump = serde_json::json!([
            node(41, AEC_SOURCE_NAME),
            node(42, AEC_SINK_NAME),
            node(55, "bluez_input.64_A2_F9_B8_21_94.headset-head-unit"),
            node(56, "bluez_output.64_A2_F9_B8_21_94.headset-head-unit"),
            node(60, "alsa_input.pci-0000_00_1f.3.analog-stereo"),
            node(61, "alsa_output.pci-0000_00_1f.3.analog-stereo"),
            link(55, 61),
            link(60, 56),
        ]);
        assert_eq!(check_links(&dump), Some(false));
    }

    #[test]
    fn links_inconclusive_without_sco_nodes() {
        // No call yet: our nodes exist, no Bluetooth nodes at all.
        let dump = serde_json::json!([
            node(41, AEC_SOURCE_NAME),
            node(42, AEC_SINK_NAME),
            node(60, "alsa_input.pci-0000_00_1f.3.analog-stereo"),
        ]);
        assert_eq!(check_links(&dump), None);
        // Not a dump at all.
        assert_eq!(check_links(&serde_json::json!({})), None);
    }

    #[test]
    fn links_rejected_when_aec_nodes_are_gone_but_sco_is_up() {
        let dump = serde_json::json!([
            node(55, "bluez_input.64_A2_F9_B8_21_94.headset-head-unit"),
            node(56, "bluez_output.64_A2_F9_B8_21_94.headset-head-unit"),
            node(60, "alsa_input.pci-0000_00_1f.3.analog-stereo"),
            link(60, 56),
        ]);
        assert_eq!(check_links(&dump), Some(false));
    }

    #[test]
    fn a2dp_nodes_are_not_sco_nodes() {
        // Only A2DP Bluetooth nodes (music streaming, no call):
        // inconclusive, never a false rejection.
        let dump = serde_json::json!([
            node(41, AEC_SOURCE_NAME),
            node(42, AEC_SINK_NAME),
            node(70, "bluez_output.64_A2_F9_B8_21_94.a2dp-sink"),
            link(70, 42),
        ]);
        assert_eq!(check_links(&dump), None);
    }

    #[test]
    fn session_active_until_the_check_disproves_it() {
        let mut session = AecSession {
            module_index: 24,
            prev_sink: None,
            prev_source: None,
            verified: None,
            verify_attempts: 0,
            mic_source: None,
        };
        assert!(session.active());
        assert!(session.needs_verify());
        session.note_verify_attempt(None);
        assert!(session.active());
        assert!(session.needs_verify());
        session.note_verify_attempt(Some(false));
        assert!(!session.active());
        assert!(!session.needs_verify());
    }

    #[test]
    fn verify_budget_runs_out_after_five_inconclusive_checks() {
        let mut session = AecSession {
            module_index: 24,
            prev_sink: None,
            prev_source: None,
            verified: None,
            verify_attempts: 0,
            mic_source: None,
        };
        for _ in 0..5 {
            assert!(session.needs_verify());
            session.note_verify_attempt(None);
        }
        assert!(!session.needs_verify());
        // Still counts as active: inconclusive is not disproof.
        assert!(session.active());
    }

    #[test]
    fn pactl_sources_parse_name_and_description_per_block() {
        let output = "Source #0\n\
            \tState: SUSPENDED\n\
            \tName: alsa_output.pci-0000_00_1f.3.analog-stereo.monitor\n\
            \tDescription: Monitor of Built-in Audio Analog Stereo\n\
            \tDriver: PipeWire\n\
            \n\
            Source #1\n\
            \tState: SUSPENDED\n\
            \tName: alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback\n\
            \tDescription: USB Audio Device Mono\n\
            \tDriver: PipeWire\n\
            \n\
            Source #2\n\
            \tState: RUNNING\n\
            \tName: alsa_input.usb-WebMic_HD_Pro-00.analog-stereo\n\
            \tDescription: WebMic HD Pro Analog Stereo\n\
            \tDriver: PipeWire\n";
        assert_eq!(
            parse_pactl_sources(output),
            vec![
                (
                    "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor".to_string(),
                    "Monitor of Built-in Audio Analog Stereo".to_string(),
                ),
                (
                    "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                        .to_string(),
                    "USB Audio Device Mono".to_string(),
                ),
                (
                    "alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string(),
                    "WebMic HD Pro Analog Stereo".to_string(),
                ),
            ]
        );
        assert!(parse_pactl_sources("").is_empty());
    }

    #[test]
    fn source_node_matches_description_then_node_name() {
        let sources = vec![
            (
                "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                    .to_string(),
                "USB Audio Device Mono".to_string(),
            ),
            (
                "alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string(),
                "WebMic HD Pro Analog Stereo".to_string(),
            ),
        ];
        // The picked mic is the cpal name = the ALSA description.
        assert_eq!(
            find_source_node(&sources, "WebMic HD Pro Analog Stereo"),
            Some("alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string())
        );
        // A stored id that already is a node name matches directly.
        assert_eq!(
            find_source_node(
                &sources,
                "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
            ),
            Some(
                "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                    .to_string()
            )
        );
        // An unplugged or renamed mic resolves to nothing — the
        // caller falls back to the default source.
        assert_eq!(find_source_node(&sources, "Gone Mic"), None);
        assert_eq!(find_source_node(&[], "WebMic HD Pro Analog Stereo"), None);
    }

    #[test]
    fn source_node_matches_a_pick_without_the_profile_suffix() {
        let sources = vec![
            (
                "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback"
                    .to_string(),
                "USB Audio Device Mono".to_string(),
            ),
            (
                "alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string(),
                "WebMic HD Pro Analog Stereo".to_string(),
            ),
        ];
        // The cpal name is the bare card name; the Description adds
        // the profile. Normalized containment still finds it.
        assert_eq!(
            find_source_node(&sources, "WebMic HD Pro"),
            Some("alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string())
        );
        // A pick with extra bits (an ALSA device suffix) matches
        // the other way round.
        assert_eq!(
            find_source_node(&sources, "WebMic HD Pro Analog Stereo (hw:2,0)"),
            Some("alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string())
        );
        // Case and punctuation don't matter.
        assert_eq!(
            find_source_node(&sources, "webmic-hd-pro"),
            Some("alsa_input.usb-WebMic_HD_Pro-00.analog-stereo".to_string())
        );
        // A pick that normalizes to nothing matches nothing, and an
        // unrelated pick still misses.
        assert_eq!(find_source_node(&sources, "---"), None);
        assert_eq!(find_source_node(&sources, "Gone Mic"), None);
    }

    #[test]
    fn source_node_never_matches_a_monitor_source() {
        // The real WebMic nodes from the device log: pactl lists
        // the monitor first, and its Description contains the
        // card name — before the monitor exclusion the containment
        // tier grabbed it, the echo-cancel module mastered from a
        // silent loopback, and the far end heard nothing.
        let sources = vec![
            (
                "alsa_output.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo.monitor"
                    .to_string(),
                "Monitor of WebMic HD Pro Analog Stereo".to_string(),
            ),
            (
                "alsa_input.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo"
                    .to_string(),
                "WebMic HD Pro Analog Stereo".to_string(),
            ),
        ];
        assert_eq!(
            find_source_node(&sources, "WebMic HD Pro"),
            Some(
                "alsa_input.usb-JIAYZMicro_WebMic_HD_Pro_iAP_Interface-00.analog-stereo"
                    .to_string()
            )
        );
        // A monitor on its own is not a match — the caller falls
        // back to the default source rather than mastering from
        // a loopback.
        assert_eq!(find_source_node(&sources[..1], "WebMic HD Pro"), None);
    }
}
