import SwiftUI
import WebKit

final class LocalAssetSchemeHandler: NSObject, WKURLSchemeHandler {
    private let rootURL: URL

    init(rootURL: URL) {
        self.rootURL = rootURL
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(NSError(domain: "Pantry", code: 400))
            return
        }
        var rel = url.path
        if rel.isEmpty || rel == "/" {
            rel = "/index.html"
        }
        let fileURL = rootURL.appendingPathComponent(rel.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
        guard let data = try? Data(contentsOf: fileURL) else {
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            urlSchemeTask.didReceive(resp)
            urlSchemeTask.didFinish()
            return
        }
        let mime = mimeType(for: fileURL.pathExtension)
        let resp = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": mime, "Content-Length": "\(data.count)"]
        )!
        urlSchemeTask.didReceive(resp)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        default: return "application/octet-stream"
        }
    }
}

struct PantryWebView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        if let wwwURL = Bundle.module.url(forResource: "www", withExtension: nil) {
            config.setURLSchemeHandler(LocalAssetSchemeHandler(rootURL: wwwURL), forURLScheme: "pantry")
        }

        let userScript = WKUserScript(
            source: "window.PANTRY_NATIVE = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(userScript)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.05, green: 0.07, blue: 0.09, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.load(URLRequest(url: URL(string: "pantry://localhost/index.html")!))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

@main
struct PantryApp: App {
    var body: some Scene {
        WindowGroup {
            PantryWebView()
                .ignoresSafeArea()
                .preferredColorScheme(.dark)
        }
    }
}
