import SwiftUI
import WebKit
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif
import CrewKit

/// A draft an agent showed: by its doc id (loaded), or with its content right here (older previews).
struct DocRef: Identifiable, Hashable {
  var id: String
  /// The thread the draft belongs to: where its `attachments/<file>` images come from.
  var threadId: String?
  var title: String
  var format: DocFormat
  var content: String?
}

struct DocSheet: View {
  @Environment(AppModel.self) private var model
  @Environment(\.dismiss) private var dismiss
  var ref: DocRef
  @State private var content: String?
  @State private var format: DocFormat
  @State private var error: String?

  init(ref: DocRef) {
    self.ref = ref
    _content = State(initialValue: ref.content)
    _format = State(initialValue: ref.format)
  }

  var body: some View {
    NavigationStack {
      Group {
        if let content {
          switch format {
          case .html:
            HTMLView(html: content, threadId: ref.threadId)
          case .concepts:
            ConceptsView(json: content)
          default:
            ScrollView {
              MarkdownView(text: content).padding(20)
            }
          }
        } else if let error {
          ContentUnavailableView("Could not open this draft", systemImage: "doc.questionmark", description: Text(error))
        } else {
          ProgressView()
        }
      }
      .navigationTitle(ref.title)
      .inlineTitle()
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done", systemImage: "checkmark") { dismiss() }
        }
        if let content, format == .markdown {
          ToolbarItem(placement: .primaryAction) {
            ShareLink(item: content, preview: SharePreview(ref.title))
          }
        }
      }
    }
    .task {
      guard content == nil else { return }
      do {
        let doc = try await model.loadDoc(ref.id)
        content = doc.content
        format = doc.format
      } catch {
        self.error = error.localizedDescription
      }
    }
  }
}

/// An HTML draft (a landing page, an email), sandboxed as in the Mac app: no
/// scripts, and links open in Safari instead of inside the draft.
private struct HTMLView: View {
  @Environment(AppModel.self) private var model
  var html: String
  var threadId: String?
  @State private var page: WebPage?

  var body: some View {
    Group {
      if let page { WebView(page) } else { Color.clear }
    }
    .task(id: html) {
      let page = page ?? makePage()
      self.page = page
      page.load(html: styledHTML(html), baseURL: draftBase)
    }
  }

  /// The draft's `attachments/<file>` (thread images and videos) resolve against draftBase and come
  /// from AttachmentScheme, as WebKit asks for them: the page shows at once, and its own form of the
  /// URL (quoted or not, entities, srcset) is WebKit's to read. The Mac app inlines them as data: URLs.
  private func makePage() -> WebPage {
    var config = WebPage.Configuration()
    config.defaultNavigationPreferences.allowsContentJavaScript = false
    config.websiteDataStore = .nonPersistent()
    if let scheme = URLScheme(draftScheme) {
      let model = model, threadId = threadId
      config.urlSchemeHandlers[scheme] = AttachmentScheme { file in
        guard let threadId else { return nil }
        return await model.attachmentData(threadId: threadId, file: file)
      }
    }
    return WebPage(configuration: config, navigationDecider: LinksOutside())
  }
}

private let draftScheme = "crew-draft"
private let draftBase = URL(string: "\(draftScheme)://draft/")!

/// Serves `crew-draft://draft/attachments/<file>` from the thread's files, with byte ranges for video.
private nonisolated struct AttachmentScheme: URLSchemeHandler {
  let load: @Sendable (String) async -> Data?
  private let cache = FileCache()

  func reply(for request: URLRequest) -> AsyncThrowingStream<URLSchemeTaskResult, any Error> {
    AsyncThrowingStream { continuation in
      let task = Task {
        guard let url = request.url, let file = attachmentFile(url.path),
              let data = await cache.get(file, load: load) else {
          continuation.finish(throwing: URLError(.fileDoesNotExist))
          return
        }
        let total = data.count
        var status = 200
        var slice = data[...]
        var headers = ["Content-Type": mimeType(file), "Accept-Ranges": "bytes"]
        switch byteRange(request.value(forHTTPHeaderField: "Range"), total: total) {
        case .whole: break
        case .part(let range):
          status = 206
          slice = data[range]
          headers["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(total)"
        case .unsatisfiable:
          status = 416
          slice = Data()[...]
          headers["Content-Range"] = "bytes */\(total)"
        }
        headers["Content-Length"] = String(slice.count)
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
          continuation.finish(throwing: URLError(.badServerResponse))
          return
        }
        continuation.yield(.response(response))
        continuation.yield(.data(Data(slice)))
        continuation.finish()
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }
}

/// The draft's files while it is open: one download per file, even when a video asks for several
/// ranges at once. Only the few most recent are kept.
private actor FileCache {
  private var files: [(file: String, data: Task<Data?, Never>)] = []

  func get(_ file: String, load: @escaping @Sendable (String) async -> Data?) async -> Data? {
    if let i = files.firstIndex(where: { $0.file == file }) {
      let hit = files.remove(at: i)
      files.append(hit)
      return await hit.data.value
    }
    let task = Task { await load(file) }
    files.append((file, task))
    if files.count > 4 { files.removeFirst() }
    let data = await task.value
    if data == nil { files.removeAll { $0.file == file } }
    return data
  }
}

/// `/attachments/<file>`: a thread file, as the Mac app accepts them (no folders, no `..`).
nonisolated func attachmentFile(_ path: String) -> String? {
  guard let m = path.wholeMatch(of: /\/attachments\/([\w][\w.-]*)/) else { return nil }
  return String(m.output.1)
}

enum ByteRange: Equatable { case whole, part(Range<Int>), unsatisfiable }

/// A Range header (`bytes=a-b`, `bytes=a-`, `bytes=-n`) against `total` bytes. One that does not
/// parse, or a number too large to read, is ignored (the whole file), as HTTP says.
nonisolated func byteRange(_ header: String?, total: Int) -> ByteRange {
  guard let header, let m = header.wholeMatch(of: /bytes=(\d*)-(\d*)/) else { return .whole }
  let first = m.output.1, last = m.output.2
  let a = first.isEmpty ? nil : Int(first), b = last.isEmpty ? nil : Int(last)
  if (!first.isEmpty && a == nil) || (!last.isEmpty && b == nil) { return .whole }
  switch (a, b) {
  case let (a?, b?):
    guard a <= b else { return .whole }
    return a < total ? .part(a..<(min(b, total - 1) + 1)) : .unsatisfiable
  case let (a?, nil):
    return a < total ? .part(a..<total) : .unsatisfiable
  case let (nil, n?):
    return n > 0 && total > 0 ? .part(max(0, total - n)..<total) : .unsatisfiable
  default:
    return .whole
  }
}

/// Crew's tokens and document styles (packages/ui), as the Mac app puts them in every HTML draft.
/// The files are symlinks to packages/ui; SwiftPM's older native build system copies them as links,
/// which leaves this empty (DraftHTMLTests.bundlesTheCSS catches that).
let documentCSS: String = ["tokens", "document"]
  .compactMap { Bundle.module.url(forResource: $0, withExtension: "css") }
  .compactMap { try? String(contentsOf: $0, encoding: .utf8) }
  .joined(separator: "\n")

/// An agent's HTML ready for the phone, as prepareHtml in apps/mac/src/components/PreviewPanel.tsx:
/// Crew's styles go first in <head>, so the draft looks like the app unless the agent styled it
/// itself (the defaults have no specificity). Without a viewport tag, WebKit would lay the page
/// out 980px wide and shrink it to fit.
func styledHTML(_ html: String, css: String = documentCSS) -> String {
  // Comments and text-only elements (title, script, style, textarea) blanked out, same length,
  // so a <head> or viewport written in one does not count.
  let masked = html
    .replacing(/<!--[\s\S]*?(?:-->|$)/) { String(repeating: " ", count: $0.output.count) }
    .replacing(/(?i)(<(title|script|style|textarea)\b[^>]*>)[\s\S]*?(?:<\/\2\s*>|$)/) {
      String($0.output.1) + String(repeating: " ", count: $0.output.0.count - $0.output.1.count)
    }
  var head = "<style data-crew>\n\(css)\n</style>"
  if masked.firstMatch(of: /(?i)<meta(?:[^>"']|"[^"]*"|'[^']*')*?\sname\s*=\s*(?:"viewport"|'viewport'|viewport(?=[\s\/>]))/) == nil {
    head = #"<meta name="viewport" content="width=device-width, initial-scale=1">"# + head
  }
  // After <head …>, else after <html …>, else after the doctype, else at the very start.
  for tag in [/(?i)<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/, /(?i)<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/, /(?i)<!doctype[^>]*>/] {
    if let m = masked.firstMatch(of: tag) {
      let end = masked.distance(from: masked.startIndex, to: m.range.upperBound)
      let at = html.index(html.startIndex, offsetBy: end)
      return String(html[..<at]) + head + String(html[at...])
    }
  }
  return head + html
}

private nonisolated func mimeType(_ file: String) -> String {
  switch file.split(separator: ".").last?.lowercased() {
  case "png": "image/png"
  case "jpg", "jpeg": "image/jpeg"
  case "gif": "image/gif"
  case "webp": "image/webp"
  case "svg": "image/svg+xml"
  case "heic": "image/heic"
  case "mp4", "m4v": "video/mp4"
  case "mov": "video/quicktime"
  case "webm": "video/webm"
  default: "application/octet-stream"
  }
}

/// Ad concepts, as a simple list: the Mac app draws them as ad mockups.
private struct ConceptsView: View {
  var json: String

  private struct Board: Decodable {
    struct Concept: Decodable {
      struct Headline: Decodable {
        var text: String
        init(from decoder: Decoder) throws {
          if let s = try? decoder.singleValueContainer().decode(String.self) { text = s; return }
          text = try decoder.container(keyedBy: K.self).decode(String.self, forKey: .text)
        }
        enum K: String, CodingKey { case text }
      }
      var name: String
      var angle: String
      var headlines: [Headline]
      var primaryText: String?
      var notes: String?
    }
    var intro: String?
    var concepts: [Concept]
  }

  var body: some View {
    if let board = try? JSONDecoder().decode(Board.self, from: Data(json.utf8)) {
      List {
        if let intro = board.intro { Text(inline(intro)).foregroundStyle(.secondary) }
        ForEach(Array(board.concepts.enumerated()), id: \.offset) { i, c in
          Section("\(i + 1). \(c.name)") {
            Text(inline(c.angle))
            ForEach(Array(c.headlines.enumerated()), id: \.offset) { _, h in
              Text(inline(h.text)).font(.headline)
            }
            if let p = c.primaryText { Text(inline(p)).font(.subheadline).foregroundStyle(.secondary) }
            if let n = c.notes { Label(n, systemImage: "exclamationmark.bubble").font(.footnote).foregroundStyle(.orange) }
          }
        }
      }
    } else {
      ScrollView { Text(json).font(.system(.footnote, design: .monospaced)).padding() }
    }
  }
}

private struct LinksOutside: WebPage.NavigationDeciding {
  @MainActor
  func decidePolicy(for action: WebPage.NavigationAction, preferences: inout WebPage.NavigationPreferences) async -> WKNavigationActionPolicy {
    guard let url = action.request.url else { return .cancel }
    if url.scheme == draftScheme {
      // The draft itself, and its #section links; not a page of its own for one of its files.
      guard action.navigationType == .linkActivated else { return .allow }
      var bare = URLComponents(url: url, resolvingAgainstBaseURL: false)
      bare?.fragment = nil
      return url.fragment != nil && bare?.url == draftBase ? .allow : .cancel
    }
    guard url.scheme == "http" || url.scheme == "https" else { return .allow }
    if action.navigationType == .linkActivated { openOutside(url) }
    return .cancel
  }
}

@MainActor
private func openOutside(_ url: URL) {
  #if canImport(UIKit)
  UIApplication.shared.open(url)
  #else
  NSWorkspace.shared.open(url)
  #endif
}
