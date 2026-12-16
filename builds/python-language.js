// Python completion and diagnostics: basedpyright in a web worker, wired to
// Monaco through a small LSP bridge. Only models with a file:// URI under
// WORKSPACE (the lesson editor's) are sent to Pyright.
import {
	BrowserMessageReader,
	BrowserMessageWriter,
	createMessageConnection,
} from "vscode-jsonrpc/browser";

export const WORKSPACE = "/workspace";
const WORKER_URL = "/js/pyright/pyright.worker.js";
const STUBS_URL = "/js/pyright/stubs.json"; // built by builds/build-python-stubs.py
const LIB = "/lib"; // outside WORKSPACE, so Pyright does not check the stubs

// LSP CompletionItemKind numbers, mapped to Monaco's kinds by name.
const LSP_KINDS = [
	"", "Text", "Method", "Function", "Constructor", "Field", "Variable",
	"Class", "Interface", "Module", "Property", "Unit", "Value", "Enum",
	"Keyword", "Snippet", "Color", "File", "Reference", "Folder",
	"EnumMember", "Constant", "Struct", "Event", "Operator", "TypeParameter",
];

/**
 * Start Pyright when the first lesson Python model appears.
 * @param {typeof import("monaco-editor")} monaco
 * @param {string[]} extraPaths directories whose modules every file can import
 */
export function enablePython(monaco, extraPaths) {
	let client = null;
	const track = (model) => {
		if (model.getLanguageId() !== "python" || model.uri.scheme !== "file") return;
		client ??= startClient(monaco, extraPaths);
		client.then((open) => open(model));
	};
	monaco.editor.getModels().forEach(track);
	monaco.editor.onDidCreateModel(track);
}

async function startClient(monaco, extraPaths) {
	const stubs = await (await fetch(STUBS_URL)).json();
	const files = {
		[`${WORKSPACE}/pyrightconfig.json`]: JSON.stringify({
			pythonVersion: "3.10", // the execution server's Python
			typeCheckingMode: "standard",
			reportMissingModuleSource: "none", // stubs only here; the server has the source
			extraPaths: [LIB, ...extraPaths],
		}),
	};
	for (const [path, text] of Object.entries(stubs)) files[`${LIB}/${path}`] = text;

	const worker = new Worker(WORKER_URL, { name: "pyright-foreground" });
	worker.postMessage({ type: "browser/boot", mode: "foreground" });
	// The foreground worker asks the page to start its background workers.
	worker.addEventListener("message", (e) => {
		if (e.data?.type !== "browser/newWorker") return;
		const { initialData, port } = e.data;
		const background = new Worker(WORKER_URL, { name: "pyright-background" });
		background.postMessage(
			{ type: "browser/boot", mode: "background", initialData, port },
			[port]
		);
	});

	const conn = createMessageConnection(
		new BrowserMessageReader(worker),
		new BrowserMessageWriter(worker)
	);
	conn.onNotification("textDocument/publishDiagnostics", ({ uri, diagnostics }) => {
		const model = monaco.editor.getModel(monaco.Uri.parse(uri));
		if (model) monaco.editor.setModelMarkers(model, "pyright", diagnostics.map((d) => toMarker(monaco, d)));
	});
	conn.onRequest("workspace/configuration", ({ items }) => items.map(() => null));
	conn.listen();

	await conn.sendRequest("initialize", {
		processId: null,
		rootPath: `${WORKSPACE}/`,
		rootUri: `file://${WORKSPACE}/`,
		capabilities: {
			textDocument: { publishDiagnostics: { tagSupport: { valueSet: [1, 2] } } },
		},
		initializationOptions: { files },
	});
	conn.sendNotification("initialized", {});
	registerCompletion(monaco, conn);

	return (model) => {
		if (model.isDisposed()) return;
		const textDocument = { uri: model.uri.toString() };
		// Put the file in Pyright's in-memory file system so other files can import it.
		conn.sendNotification("pyright/createFile", textDocument);
		conn.sendNotification("textDocument/didOpen", {
			textDocument: { ...textDocument, languageId: "python", version: model.getVersionId(), text: model.getValue() },
		});
		const change = model.onDidChangeContent(() =>
			conn.sendNotification("textDocument/didChange", {
				textDocument: { ...textDocument, version: model.getVersionId() },
				contentChanges: [{ text: model.getValue() }],
			})
		);
		model.onWillDispose(() => {
			change.dispose();
			conn.sendNotification("textDocument/didClose", { textDocument });
			conn.sendNotification("pyright/deleteFile", textDocument);
		});
	};
}

function registerCompletion(monaco, conn) {
	monaco.languages.registerCompletionItemProvider("python", {
		triggerCharacters: [".", "[", '"', "'"],
		async provideCompletionItems(model, position) {
			const result = await conn
				.sendRequest("textDocument/completion", {
					textDocument: { uri: model.uri.toString() },
					position: { line: position.lineNumber - 1, character: position.column - 1 },
				})
				.catch(() => null);
			if (!result) return { suggestions: [] };
			const items = Array.isArray(result) ? result : result.items;
			const word = model.getWordUntilPosition(position);
			const wordRange = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
			const kinds = monaco.languages.CompletionItemKind;
			return {
				incomplete: !Array.isArray(result) && result.isIncomplete,
				suggestions: items.map((item) => ({
					label: item.label,
					kind: kinds[LSP_KINDS[item.kind]] ?? kinds.Text,
					detail: item.detail,
					documentation: item.documentation?.value ?? item.documentation,
					sortText: item.sortText,
					filterText: item.filterText,
					insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
					range: item.textEdit ? toRange(monaco, item.textEdit.range ?? item.textEdit.replace) : wordRange,
					// Auto-import completions add an import line.
					additionalTextEdits: item.additionalTextEdits?.map((e) => ({ range: toRange(monaco, e.range), text: e.newText })),
				})),
			};
		},
	});
}

function toRange(monaco, { start, end }) {
	return new monaco.Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
}

function toMarker(monaco, d) {
	const s = monaco.MarkerSeverity;
	const range = toRange(monaco, d.range);
	return {
		startLineNumber: range.startLineNumber,
		startColumn: range.startColumn,
		endLineNumber: range.endLineNumber,
		endColumn: range.endColumn,
		message: d.message,
		severity: [s.Error, s.Error, s.Warning, s.Info, s.Hint][d.severity ?? 1],
		tags: d.tags,
		source: d.source,
		code: d.code === undefined ? undefined : String(d.code),
	};
}
