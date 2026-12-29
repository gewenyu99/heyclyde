// Native macOS display & window helper for Clyde for Orca.
// Uses only built-in macOS frameworks (AppKit, CoreGraphics, ApplicationServices).
// Never changes display resolution, refresh rate, rotation, or HiDPI scaling mode.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

struct RectOut: Codable {
  let x: Int
  let y: Int
  let width: Int
  let height: Int
}

struct DisplayIdentityOut: Codable {
  let uuid: String?
  let vendor: UInt32
  let model: UInt32
  let serial: UInt32
  let name: String
  let builtin: Bool
}

struct DisplayOut: Codable {
  let displayId: UInt32
  let identity: DisplayIdentityOut
  let isMain: Bool
  let rotation: Double
  let scale: Double
  let logical: RectOut
  let workArea: RectOut
  let pixelWidth: Int
  let pixelHeight: Int
  let refreshHz: Double
  let orientation: String
}

struct WindowOut: Codable {
  let windowId: UInt32
  let pid: Int32
  let owner: String
  let title: String
  let bounds: RectOut
  let displayId: UInt32?
  let coversFullDisplay: Bool
  let likelyFullScreen: Bool
}

struct FrontmostOut: Codable {
  let name: String
  let bundleId: String
  let pid: Int32
}

struct ProbeOut: Codable {
  let platform: String
  let axTrusted: Bool
  let screensHaveSeparateSpaces: Bool
  let frontmost: FrontmostOut?
  let displays: [DisplayOut]
  let windows: [WindowOut]
}

struct RestoreOut: Codable {
  let ok: Bool
  let status: String
  let axTrusted: Bool
  let fullscreenExited: Bool
  let unminimized: Bool
  let windowId: UInt32?
  let before: RectOut?
  let after: RectOut?
  let error: String?
}

func primaryScreenHeight() -> CGFloat {
  if let mainScreen = NSScreen.screens.first(where: { screen in
    let num = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    return CGDisplayIsMain(num) != 0
  }) {
    return mainScreen.frame.size.height
  }
  return NSScreen.screens.first?.frame.size.height ?? 0
}

func uuidString(for displayID: CGDirectDisplayID) -> String? {
  guard let raw = CGDisplayCreateUUIDFromDisplayID(displayID) else { return nil }
  return CFUUIDCreateString(nil, raw.takeRetainedValue()) as String
}

func collectDisplays() -> [DisplayOut] {
  let primaryH = primaryScreenHeight()
  return NSScreen.screens.map { screen in
    let num = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    let cgBounds = CGDisplayBounds(num)
    let vf = screen.visibleFrame
    let cgWorkY = primaryH - (vf.origin.y + vf.size.height)
    let mode = CGDisplayCopyDisplayMode(num)
    let pixW = mode?.pixelWidth ?? Int(round(cgBounds.width * screen.backingScaleFactor))
    let pixH = mode?.pixelHeight ?? Int(round(cgBounds.height * screen.backingScaleFactor))
    let hz = mode?.refreshRate ?? 0
    let rot = CGDisplayRotation(num)
    let logW = Int(round(cgBounds.width))
    let logH = Int(round(cgBounds.height))
    return DisplayOut(
      displayId: num,
      identity: DisplayIdentityOut(
        uuid: uuidString(for: num),
        vendor: CGDisplayVendorNumber(num),
        model: CGDisplayModelNumber(num),
        serial: CGDisplaySerialNumber(num),
        name: screen.localizedName,
        builtin: CGDisplayIsBuiltin(num) != 0
      ),
      isMain: CGDisplayIsMain(num) != 0,
      rotation: rot,
      scale: Double(screen.backingScaleFactor),
      logical: RectOut(
        x: Int(round(cgBounds.origin.x)),
        y: Int(round(cgBounds.origin.y)),
        width: logW,
        height: logH
      ),
      workArea: RectOut(
        x: Int(round(vf.origin.x)),
        y: Int(round(cgWorkY)),
        width: Int(round(vf.size.width)),
        height: Int(round(vf.size.height))
      ),
      pixelWidth: pixW,
      pixelHeight: pixH,
      refreshHz: (hz * 100).rounded() / 100,
      orientation: logH > logW ? "portrait" : "landscape"
    )
  }
}

func intersectionArea(_ a: RectOut, _ b: RectOut) -> Int {
  let x1 = max(a.x, b.x)
  let y1 = max(a.y, b.y)
  let x2 = min(a.x + a.width, b.x + b.width)
  let y2 = min(a.y + a.height, b.y + b.height)
  if x2 <= x1 || y2 <= y1 { return 0 }
  return (x2 - x1) * (y2 - y1)
}

func collectAXFullScreenMap(for pid: Int32) -> [CGWindowID: Bool] {
  var map: [CGWindowID: Bool] = [:]
  let appEl = AXUIElementCreateApplication(pid)
  var windowsRef: CFTypeRef?
  guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
        let axWindows = windowsRef as? [AXUIElement] else {
    return map
  }
  for win in axWindows {
    var wid: CGWindowID = 0
    if _AXUIElementGetWindow(win, &wid) == .success, let fs = readAXBool(win, "AXFullScreen") {
      map[wid] = fs
    }
  }
  return map
}

func collectWindows(displays: [DisplayOut], axTrusted: Bool) -> [WindowOut] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
    return []
  }
  var axFsCache: [Int32: [CGWindowID: Bool]] = [:]
  var result: [WindowOut] = []
  for w in list {
    let layer = w[kCGWindowLayer as String] as? Int ?? -1
    if layer != 0 { continue }
    guard let wid = w[kCGWindowNumber as String] as? UInt32,
          let pid = w[kCGWindowOwnerPID as String] as? Int32,
          let boundsDict = w[kCGWindowBounds as String] as? [String: Any] else { continue }
    let rawX = (boundsDict["X"] as? Double) ?? 0
    let rawY = (boundsDict["Y"] as? Double) ?? 0
    let rawW = (boundsDict["Width"] as? Double) ?? 0
    let rawH = (boundsDict["Height"] as? Double) ?? 0
    if !rawX.isFinite || !rawY.isFinite || !rawW.isFinite || !rawH.isFinite { continue }
    let x = Int(round(rawX))
    let y = Int(round(rawY))
    let width = Int(round(rawW))
    let height = Int(round(rawH))
    if width <= 0 || height <= 0 { continue }
    let rect = RectOut(x: x, y: y, width: width, height: height)
    let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (w[kCGWindowName as String] as? String) ?? ""
    var bestDisplay: DisplayOut? = nil
    var bestArea = 0
    for d in displays {
      let area = intersectionArea(rect, d.logical)
      if area > bestArea {
        bestArea = area
        bestDisplay = d
      }
    }
    let coversFull: Bool = {
      guard let d = bestDisplay else { return false }
      return abs(rect.x - d.logical.x) <= 2
        && abs(rect.y - d.logical.y) <= 2
        && abs(rect.width - d.logical.width) <= 2
        && abs(rect.height - d.logical.height) <= 2
    }()
    let likelyFS: Bool = {
      guard let d = bestDisplay else { return false }
      if axTrusted && coversFull {
        if axFsCache[pid] == nil {
          axFsCache[pid] = collectAXFullScreenMap(for: pid)
        }
        if let exactFs = axFsCache[pid]?[wid] {
          return exactFs
        }
      }
      let hasMenuBarInset = d.workArea.height < d.logical.height || d.workArea.y > d.logical.y
      return coversFull && hasMenuBarInset
    }()
    result.append(WindowOut(
      windowId: wid,
      pid: pid,
      owner: owner,
      title: title,
      bounds: rect,
      displayId: bestDisplay?.displayId,
      coversFullDisplay: coversFull,
      likelyFullScreen: likelyFS
    ))
  }
  return result
}

func currentFrontmost() -> FrontmostOut? {
  guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
  return FrontmostOut(
    name: app.localizedName ?? "",
    bundleId: app.bundleIdentifier ?? "",
    pid: app.processIdentifier
  )
}

func readAXPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success,
        let axVal = value,
        CFGetTypeID(axVal) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  return AXValueGetValue(axVal as! AXValue, .cgPoint, &pt) ? pt : nil
}

func readAXSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success,
        let axVal = value,
        CFGetTypeID(axVal) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  return AXValueGetValue(axVal as! AXValue, .cgSize, &sz) ? sz : nil
}

func readAXBool(_ el: AXUIElement, _ attr: String) -> Bool? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success,
        let b = value as? Bool else { return nil }
  return b
}

func readAXFrame(_ el: AXUIElement) -> RectOut? {
  guard let pt = readAXPoint(el, kAXPositionAttribute),
        let sz = readAXSize(el, kAXSizeAttribute),
        pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite else { return nil }
  return RectOut(x: Int(round(pt.x)), y: Int(round(pt.y)), width: Int(round(sz.width)), height: Int(round(sz.height)))
}

func setAXPoint(_ el: AXUIElement, x: CGFloat, y: CGFloat) -> AXError {
  var pt = CGPoint(x: x, y: y)
  guard let val = AXValueCreate(.cgPoint, &pt) else { return .failure }
  return AXUIElementSetAttributeValue(el, kAXPositionAttribute as CFString, val)
}

func setAXSize(_ el: AXUIElement, width: CGFloat, height: CGFloat) -> AXError {
  var sz = CGSize(width: width, height: height)
  guard let val = AXValueCreate(.cgSize, &sz) else { return .failure }
  return AXUIElementSetAttributeValue(el, kAXSizeAttribute as CFString, val)
}

func runRestoreAX(args: [String]) -> RestoreOut {
  let trusted = AXIsProcessTrusted()
  guard trusted else {
    return RestoreOut(
      ok: false,
      status: "accessibility_required",
      axTrusted: false,
      fullscreenExited: false,
      unminimized: false,
      windowId: nil,
      before: nil,
      after: nil,
      error: "macOS Accessibility permission is not granted to this process."
    )
  }
  guard args.count >= 8,
        let pid = Int32(args[0]),
        let wantWid = UInt32(args[1]),
        let x = Double(args[2]),
        let y = Double(args[3]),
        let w = Double(args[4]),
        let h = Double(args[5]),
        x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0,
        let exitFSFlag = Int(args[6]),
        let timeoutMs = Int(args[7]),
        timeoutMs >= 0 else {
    return RestoreOut(ok: false, status: "invalid_args", axTrusted: true, fullscreenExited: false, unminimized: false, windowId: nil, before: nil, after: nil, error: "Expected: restore-ax <pid> <windowId|0> <x> <y> <w> <h> <exitFS:0|1> <timeoutMs>")
  }

  let appEl = AXUIElementCreateApplication(pid)
  var windowsRef: CFTypeRef?
  let winErr = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef)
  guard winErr == .success, let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty else {
    return RestoreOut(ok: false, status: "window_not_found", axTrusted: true, fullscreenExited: false, unminimized: false, windowId: nil, before: nil, after: nil, error: "No accessible windows found for pid \(pid).")
  }

  var target: AXUIElement? = nil
  var resolvedWid: UInt32? = nil
  for win in axWindows {
    var wid: CGWindowID = 0
    if _AXUIElementGetWindow(win, &wid) == .success {
      if wantWid == 0 || wid == wantWid {
        target = win
        resolvedWid = wid
        break
      }
    }
  }
  if target == nil && wantWid == 0 {
    target = axWindows.first
  }
  guard let win = target else {
    return RestoreOut(ok: false, status: "window_not_found", axTrusted: true, fullscreenExited: false, unminimized: false, windowId: wantWid, before: nil, after: nil, error: "Window \(wantWid) not found for pid \(pid).")
  }

  let before = readAXFrame(win)
  var fullscreenExited = false
  if exitFSFlag != 0, readAXBool(win, "AXFullScreen") == true {
    _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
    let deadline = Date().addingTimeInterval(Double(max(500, timeoutMs)) / 1000.0)
    while Date() < deadline {
      usleep(60_000)
      if readAXBool(win, "AXFullScreen") == false {
        fullscreenExited = true
        usleep(250_000)
        break
      }
    }
    if !fullscreenExited {
      return RestoreOut(ok: false, status: "fullscreen_exit_timeout", axTrusted: true, fullscreenExited: false, unminimized: false, windowId: resolvedWid, before: before, after: readAXFrame(win), error: "Window did not confirm full-screen exit before timeout.")
    }
  }

  var unminimized = false
  if readAXBool(win, kAXMinimizedAttribute) == true {
    if AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse) == .success {
      unminimized = true
      usleep(120_000)
    }
  }

  // Two-pass size -> position -> size avoids macOS cross-display clamping when target display is taller/wider than source.
  _ = setAXSize(win, width: CGFloat(w), height: CGFloat(h))
  let posErr = setAXPoint(win, x: CGFloat(x), y: CGFloat(y))
  let sizeErr = setAXSize(win, width: CGFloat(w), height: CGFloat(h))
  usleep(80_000)
  let after = readAXFrame(win)
  if posErr != .success && sizeErr != .success {
    return RestoreOut(ok: false, status: "ax_set_failed", axTrusted: true, fullscreenExited: fullscreenExited, unminimized: unminimized, windowId: resolvedWid, before: before, after: after, error: "AXPosition (\(posErr.rawValue)) and AXSize (\(sizeErr.rawValue)) failed.")
  }
  return RestoreOut(ok: true, status: "moved", axTrusted: true, fullscreenExited: fullscreenExited, unminimized: unminimized, windowId: resolvedWid, before: before, after: after, error: nil)
}

func printJson<T: Encodable>(_ value: T) {
  let enc = JSONEncoder()
  enc.outputFormatting = [.sortedKeys]
  if let data = try? enc.encode(value), let str = String(data: data, encoding: .utf8) {
    print(str)
  }
}

let argv = Array(CommandLine.arguments.dropFirst())
let cmd = argv.first ?? "probe"

switch cmd {
case "probe":
  let trusted = AXIsProcessTrusted()
  let displays = collectDisplays()
  let windows = collectWindows(displays: displays, axTrusted: trusted)
  printJson(ProbeOut(
    platform: "darwin",
    axTrusted: trusted,
    screensHaveSeparateSpaces: NSScreen.screensHaveSeparateSpaces,
    frontmost: currentFrontmost(),
    displays: displays,
    windows: windows
  ))
case "frontmost":
  printJson(currentFrontmost())
case "restore-ax":
  printJson(runRestoreAX(args: Array(argv.dropFirst())))
default:
  fputs("Unknown subcommand: \(cmd)\n", stderr)
  exit(2)
}
