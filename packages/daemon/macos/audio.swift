// tether-audio: the Mac's microphone and speaker for Tether's voice, with macOS voice processing
// (echo cancellation, so the voice does not hear itself). The daemon runs it and carries the audio
// to GPT-Live over its WebSocket (src/macaudio.ts). See DESIGN.md, "Voice".
//
//   stdout: the microphone, raw PCM16LE mono 24 kHz, without pause.
//   stdin:  frames of [1 byte kind][4 bytes length, LE][payload]
//           "A": PCM16LE mono 24 kHz to play now. "C": clear what waits to play. "Q": quit.
//   stderr: one JSON object per line: {"event":"ready"}, {"event":"level","mic":0.1,"out":0.3},
//           {"event":"denied"}, {"event":"error","message":"…"}, {"event":"noecho","message":"…"}
//           (it runs without echo cancellation, see below).
// It ends when stdin closes (the daemon ended).
import AVFoundation
import Foundation

let RATE = 24000.0

func say(_ o: [String: Any]) {
  if let d = try? JSONSerialization.data(withJSONObject: o), var s = String(data: d, encoding: .utf8) {
    s += "\n"
    FileHandle.standardError.write(s.data(using: .utf8)!)
  }
}

// --- Its own app for macOS privacy -----------------------------------------------------------------
// A process that the daemon starts counts as the daemon (node) for the microphone permission, and
// node has no usage text. So the first run starts this program again, with responsibility
// disclaimed (the SPI that Terminal and VS Code use for their child processes); macOS then asks
// about this program, by its embedded Info.plist.
typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
if getenv("TETHER_AUDIO_DISCLAIMED") == nil,
   let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim"),
   let path = Bundle.main.executablePath {
  let disclaim = unsafeBitCast(sym, to: Disclaim.self)
  var attr: posix_spawnattr_t? = nil
  posix_spawnattr_init(&attr)
  _ = disclaim(&attr, 1)
  setenv("TETHER_AUDIO_DISCLAIMED", "1", 1)
  var pid: pid_t = 0
  let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
  if posix_spawn(&pid, path, nil, &attr, argv, environ) == 0 {
    // The child has the same stdin, stdout and stderr. Pass on a stop, and end with the child.
    for sig in [SIGTERM, SIGINT, SIGHUP] {
      signal(sig, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
      src.setEventHandler { kill(pid, sig) }
      src.resume()
      _ = Unmanaged.passRetained(src)
    }
    DispatchQueue.global().async {
      var status: Int32 = 0
      waitpid(pid, &status, 0)
      exit((status >> 8) & 0xff)
    }
    dispatchMain()
  }
  // The SPI is not there: go on in this process (the permission then belongs to the parent).
}

// --- Permission ------------------------------------------------------------------------------------
func microphoneAllowed() -> Bool {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return true
  case .notDetermined:
    let wait = DispatchSemaphore(value: 0)
    var ok = false
    AVCaptureDevice.requestAccess(for: .audio) { granted in
      ok = granted
      wait.signal()
    }
    wait.wait()
    return ok
  default: return false
  }
}
// --status: print the permission (without a prompt) and end.
if CommandLine.arguments.contains("--status") {
  let names: [AVAuthorizationStatus: String] = [.authorized: "authorized", .denied: "denied", .restricted: "restricted", .notDetermined: "not_determined"]
  say(["event": "status", "microphone": names[AVCaptureDevice.authorizationStatus(for: .audio)] ?? "unknown"])
  exit(0)
}
guard microphoneAllowed() else {
  say(["event": "denied"])
  exit(2)
}

// --- The engine ------------------------------------------------------------------------------------
// Voice processing: echo cancellation, noise suppression and gain control, on the input and the
// output together (the output is the echo reference). macOS can fail to start it (error -10875,
// when the system audio is in a bad state); then the helper tries once more with a new engine, and
// at last runs without it: the microphone is then silent while the voice speaks ("gated"), so the
// voice does not hear itself, but the person cannot talk over it.
let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: RATE, channels: 1, interleaved: false)!
let sendFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: RATE, channels: 1, interleaved: true)!

let levels = DispatchQueue(label: "levels")
var micLevel: Float = 0
var outLevel: Float = 0
let stdout = FileHandle.standardOutput
var gated = false
var gateUntil: CFAbsoluteTime = 0 // while gated: the microphone is silent until then

var engine: AVAudioEngine!
var player: AVAudioPlayerNode!

// The microphone tap, for the input format that the engine has now (voice processing can change
// it: 1, 7 or 9 channels; the processed voice is the first one).
func tapMicrophone(_ input: AVAudioInputNode) -> Error? {
  input.removeTap(onBus: 0)
  let inFormat = input.outputFormat(forBus: 0)
  guard let converter = AVAudioConverter(from: inFormat, to: sendFormat) else {
    return NSError(domain: "tether", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot convert from \(inFormat)."])
  }
  if inFormat.channelCount > 1 { converter.channelMap = [0] }
  input.installTap(onBus: 0, bufferSize: 2400, format: inFormat) { buffer, _ in
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * RATE / inFormat.sampleRate) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: sendFormat, frameCapacity: capacity) else { return }
    var given = false
    var err: NSError?
    converter.convert(to: out, error: &err) { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return buffer
    }
    guard err == nil, out.frameLength > 0, let p = out.int16ChannelData?[0] else { return }
    let n = Int(out.frameLength)
    if gated && CFAbsoluteTimeGetCurrent() < gateUntil {
      for i in 0..<n { p[i] = 0 }
    }
    var sum: Float = 0
    for i in 0..<n {
      let x = Float(p[i]) / 32768
      sum += x * x
    }
    levels.sync { micLevel = max(micLevel, (sum / Float(n)).squareRoot()) }
    stdout.write(Data(bytes: p, count: n * 2))
  }
  return nil
}

func start(voiceProcessing: Bool) -> Error? {
  let e = AVAudioEngine()
  let input = e.inputNode
  // The output path first: voice processing turned on before it makes the output fail to start
  // (-10875, "PerformCommand(*outputNode, kAUInitialize)", macOS 27).
  let p = AVAudioPlayerNode()
  e.attach(p)
  e.connect(p, to: e.mainMixerNode, format: playFormat)
  if voiceProcessing {
    do {
      try input.setVoiceProcessingEnabled(true)
    } catch {
      return error
    }
    if #available(macOS 14.0, *) {
      // Do not turn down other apps' sound while Tether talks.
      input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
    }
  }
  if let err = tapMicrophone(input) { return err }
  do {
    try e.start()
  } catch {
    input.removeTap(onBus: 0)
    e.stop()
    return error
  }
  engine = e
  player = p
  // Voice processing changes the audio setup, and macOS then stops the engine (a configuration
  // change, also when a headset comes or goes). Start it again, with the microphone format of now.
  NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: .main) { _ in
    guard engine === e else { return }
    if let err = tapMicrophone(e.inputNode) {
      say(["event": "error", "message": "The audio stopped: \(err.localizedDescription)"])
      exit(1)
    }
    do {
      try e.start()
      player.play()
    } catch {
      say(["event": "error", "message": "The audio stopped: \(error.localizedDescription)"])
      exit(1)
    }
  }
  return nil
}

var failure = start(voiceProcessing: true)
if failure != nil {
  Thread.sleep(forTimeInterval: 0.5)
  failure = start(voiceProcessing: true)
}
if let vpError = failure {
  if let plainError = start(voiceProcessing: false) {
    say(["event": "error", "message": "The audio did not start: \(plainError.localizedDescription)"])
    exit(1)
  }
  gated = true
  say(["event": "noecho", "message": "macOS echo cancellation did not start (\((vpError as NSError).code)), so the microphone pauses while the voice speaks."])
}

// --- Playback --------------------------------------------------------------------------------------
// GPT-Live sends its audio at speaking speed (silence too), so a short queue is enough. When the
// queue grows past this, new audio is dropped, so the voice stays close to live.
let MAX_QUEUED = Int(RATE * 0.6)
let queue = DispatchQueue(label: "play")
var queued = 0

func play(_ data: Data) {
  let n = data.count / 2
  guard n > 0, let buf = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(n)) else { return }
  buf.frameLength = AVAudioFrameCount(n)
  let f = buf.floatChannelData![0]
  var sum: Float = 0
  data.withUnsafeBytes { raw in
    let s = raw.bindMemory(to: Int16.self)
    for i in 0..<n {
      let x = Float(Int16(littleEndian: s[i])) / 32768
      f[i] = x
      sum += x * x
    }
  }
  levels.sync { outLevel = max(outLevel, (sum / Float(n)).squareRoot()) }
  let drop: Bool = queue.sync {
    if queued > MAX_QUEUED { return true }
    queued += n
    return false
  }
  if drop { return }
  if gated {
    // Silent microphone until this audio has played, and a short tail for the room's echo.
    let ahead = Double(queue.sync { queued }) / RATE
    gateUntil = CFAbsoluteTimeGetCurrent() + ahead + 0.35
  }
  player.scheduleBuffer(buf) { queue.sync { queued -= n } }
}

func clear() {
  player.stop()
  queue.sync { queued = 0 }
  gateUntil = 0
  player.play()
}

player.play()
say(["event": "ready", "input": "\(engine.inputNode.outputFormat(forBus: 0))", "echo_cancellation": !gated])

// Levels for the page's orb, ten times a second.
let ticker = DispatchSource.makeTimerSource(queue: levels)
ticker.schedule(deadline: .now() + 0.1, repeating: 0.1)
ticker.setEventHandler {
  say(["event": "level", "mic": (micLevel * 1000).rounded() / 1000, "out": (outLevel * 1000).rounded() / 1000])
  micLevel = 0
  outLevel = 0
}
ticker.resume()

// --- Commands --------------------------------------------------------------------------------------
Thread.detachNewThread {
  let stdin = FileHandle.standardInput
  func read(_ count: Int) -> Data? {
    var d = Data()
    while d.count < count {
      let chunk = stdin.readData(ofLength: count - d.count)
      if chunk.isEmpty { return nil }
      d.append(chunk)
    }
    return d
  }
  while let head = read(5) {
    let kind = head[0]
    let len = Int(UInt32(head[1]) | UInt32(head[2]) << 8 | UInt32(head[3]) << 16 | UInt32(head[4]) << 24)
    guard let body = len > 0 ? read(len) : Data() else { break }
    switch kind {
    case UInt8(ascii: "A"): play(body)
    case UInt8(ascii: "C"): clear()
    case UInt8(ascii: "Q"): exit(0)
    default: break
    }
  }
  exit(0)
}

dispatchMain()
