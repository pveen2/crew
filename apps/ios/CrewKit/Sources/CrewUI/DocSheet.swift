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
  @State private var page: WebPage = {
    var config = WebPage.Configuration()
    config.defaultNavigationPreferences.allowsContentJavaScript = false
    config.websiteDataStore = .nonPersistent()
    return WebPage(configuration: config, navigationDecider: LinksOutside())
  }()

  var body: some View {
    WebView(page)
      .task(id: html) {
        var ready = styledHTML(html)
        if let threadId {
          ready = await inlineAttachments(ready) { await model.attachmentData(threadId: threadId, file: $0) }
        }
        page.load(html: ready, baseURL: URL(string: "about:blank")!)
      }
  }
}

/// Crew's tokens and document styles (packages/ui), as the Mac app puts them in every HTML draft.
private let documentCSS: String = ["tokens", "document"]
  .compactMap { Bundle.module.url(forResource: $0, withExtension: "css") }
  .compactMap { try? String(contentsOf: $0, encoding: .utf8) }
  .joined(separator: "\n")

/// An agent's HTML ready for the phone, as prepareHtml in apps/mac/src/components/PreviewPanel.tsx:
/// Crew's styles go first in <head>, so the draft looks like the app unless the agent styled it
/// itself (the defaults have no specificity). Without a viewport tag, WebKit would lay the page
/// out 980px wide and shrink it to fit.
func styledHTML(_ html: String, css: String = documentCSS) -> String {
  var head = "<style data-crew>\n\(css)\n</style>"
  if html.range(of: #"<meta[^>]+name\s*=\s*["']?viewport"#, options: [.regularExpression, .caseInsensitive]) == nil {
    head = #"<meta name="viewport" content="width=device-width, initial-scale=1">"# + head
  }
  // After <head …>, else after <html …>, else after the doctype, else at the very start.
  for pattern in [#"<head(\s[^>]*)?>"#, #"<html(\s[^>]*)?>"#, #"<!doctype[^>]*>"#] {
    if let r = html.range(of: pattern, options: [.regularExpression, .caseInsensitive]) {
      return html.replacingCharacters(in: r, with: html[r] + head)
    }
  }
  return head + html
}

/// `src`, `poster` or `srcset` set to `attachments/<file>` (or `./attachments/<file>`): a thread image
/// or video an agent put in a draft.
private let attachmentSlot = /(?i)(\b(?:src|poster|srcset)\s*=\s*)(["'])\s*(?:\.\/)?attachments\/([\w][\w.-]*)\s*\2/

/// Thread images and videos as data: URLs, as in the Mac app: the page has no origin and cannot
/// fetch from the conductor (that needs the app's sign-in). A file that will not load stays as it was.
func inlineAttachments(_ html: String, load: (String) async -> Data?) async -> String {
  let files = Set(html.matches(of: attachmentSlot).map { String($0.output.3) })
  var urls: [String: String] = [:]
  for file in files {
    if let data = await load(file) { urls[file] = "data:\(mimeType(file));base64,\(data.base64EncodedString())" }
  }
  return html.replacing(attachmentSlot) { m in
    guard let url = urls[String(m.output.3)] else { return String(m.output.0) }
    return "\(m.output.1)\(m.output.2)\(url)\(m.output.2)"
  }
}

private func mimeType(_ file: String) -> String {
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
    guard let url = action.request.url, url.scheme == "http" || url.scheme == "https" else { return .allow }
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
