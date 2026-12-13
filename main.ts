import {
	App,
	Editor,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TextComponent,
	setIcon,
	FileSystemAdapter,
	RequestUrlParam,
	requestUrl,
	TFile,
	MarkdownView,
} from "obsidian";
import { HttpRequest, HttpResponse } from "@aws-sdk/protocol-http";
import { HttpHandlerOptions } from "@aws-sdk/types";
import { buildQueryString } from "@aws-sdk/querystring-builder";
import { requestTimeout } from "@smithy/fetch-http-handler/dist-es/request-timeout";

import {
	FetchHttpHandler,
	FetchHttpHandlerOptions,
} from "@smithy/fetch-http-handler";

import { filesize } from "filesize";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import imageCompression from "browser-image-compression";
import { minimatch } from "minimatch";

// Remember to rename these classes and interfaces!!

interface pasteFunction {
	(
		this: HTMLElement,
		event: ClipboardEvent | DragEvent,
		editor: Editor,
	): void;
}

interface S3UploaderSettings {
	accessKey: string;
	secretKey: string;
	region: string;
	bucket: string;
	folder: string;
	imageUrlPath: string;
	uploadOnDrag: boolean;
	localUpload: boolean;
	localUploadFolder: string;
	useCustomEndpoint: boolean;
	customEndpoint: string;
	forcePathStyle: boolean;
	useCustomImageUrl: boolean;
	customImageUrl: string;
	uploadVideo: boolean;
	uploadAudio: boolean;
	uploadPdf: boolean;
	bypassCors: boolean;
	queryStringValue: string;
	queryStringKey: string;
	enableImageCompression: boolean;
	maxImageCompressionSize: number;
	imageCompressionQuality: number;
	maxImageWidthOrHeight: number;
	ignorePattern: string;
	disableAutoUploadOnCreate: boolean;
	deleteRemoteFilesOnLinkRemoval: boolean;
}

const DEFAULT_SETTINGS: S3UploaderSettings = {
	accessKey: "",
	secretKey: "",
	region: "",
	bucket: "",
	folder: "",
	imageUrlPath: "",
	uploadOnDrag: true,
	localUpload: false,
	localUploadFolder: "",
	useCustomEndpoint: false,
	customEndpoint: "",
	forcePathStyle: false,
	useCustomImageUrl: false,
	customImageUrl: "",
	uploadVideo: false,
	uploadAudio: false,
	uploadPdf: false,
	bypassCors: false,
	queryStringValue: "",
	queryStringKey: "",
	enableImageCompression: false,
	maxImageCompressionSize: 1,
	imageCompressionQuality: 0.7,
	maxImageWidthOrHeight: 4096,
	ignorePattern: "",
	disableAutoUploadOnCreate: false,
	deleteRemoteFilesOnLinkRemoval: true,
};

export default class S3UploaderPlugin extends Plugin {
	settings: S3UploaderSettings;
	s3: S3Client;
	pasteFunction: pasteFunction;

	private async replaceText(
		editor: Editor,
		target: string,
		replacement: string,
	): Promise<void> {
		const content = editor.getValue();
		const position = content.indexOf(target);

		console.log("replaceText called:", { target, replacement });

		if (position !== -1) {
			console.log("Target found at position:", position);

			// Check if we're in a table by looking for pipe characters around the target
			const surroundingBefore = content.substring(
				Math.max(0, position - 20),
				position,
			);
			const surroundingAfter = content.substring(
				position + target.length,
				Math.min(content.length, position + target.length + 20),
			);

			console.log("Surrounding text:", {
				before: surroundingBefore,
				after: surroundingAfter,
			});

			const isInTable =
				surroundingBefore.includes("|") &&
				surroundingAfter.includes("|");
			console.log("Is in table:", isInTable);

			// For tables, we need to be more careful with the replacement
			if (isInTable) {
				// Get the line containing the target
				const from = editor.offsetToPos(position);
				const to = editor.offsetToPos(position + target.length);

				console.log("Table replacement positions:", { from, to });

				try {
					// Use a more direct approach for tables
					editor.transaction({
						changes: [
							{
								from,
								to,
								text: replacement,
							},
						],
					});
					console.log("Table transaction completed");

					// Force a refresh of the editor to ensure the table renders correctly
					setTimeout(() => {
						try {
							editor.refresh();
							console.log("Editor refreshed");
						} catch (e) {
							console.error("Error refreshing editor:", e);
						}
					}, 100); // Increased timeout for better reliability
				} catch (e) {
					console.error("Error during table transaction:", e);
				}
			} else {
				// Normal replacement for non-table content
				const from = editor.offsetToPos(position);
				const to = editor.offsetToPos(position + target.length);

				console.log("Normal replacement positions:", { from, to });

				try {
					editor.transaction({
						changes: [
							{
								from,
								to,
								text: replacement,
							},
						],
					});
					console.log("Normal transaction completed");
				} catch (e) {
					console.error("Error during normal transaction:", e);
				}
			}
		} else {
			console.log("Target not found in content");
		}
	}

	private shouldIgnoreCurrentFile(): boolean {
		const noteFile = this.app.workspace.getActiveFile();
		if (!noteFile || !this.settings.ignorePattern) {
			return false;
		}

		const filePath = noteFile.path;
		return matchesGlobPattern(filePath, this.settings.ignorePattern);
	}

	async uploadFile(file: File, key: string): Promise<string> {
		// Check if S3 client is initialized
		if (!this.s3) {
			throw new Error(
				"S3 client not configured. Please configure the plugin settings first.",
			);
		}

		const buf = await file.arrayBuffer();
		await this.s3.send(
			new PutObjectCommand({
				Bucket: this.settings.bucket,
				Key: key,
				Body: new Uint8Array(buf),
				ContentType: file.type,
			}),
		);
		let urlString = this.settings.imageUrlPath + key;
		if (this.settings.queryStringKey && this.settings.queryStringValue) {
			const urlObject = new URL(urlString);

			// The searchParams property provides methods to manipulate query parameters
			urlObject.searchParams.append(
				this.settings.queryStringKey,
				this.settings.queryStringValue,
			);
			urlString = urlObject.toString();
		}
		return urlString;
	}

	async compressImage(file: File): Promise<ArrayBuffer> {
		const compressedFile = await imageCompression(file, {
			useWebWorker: false,
			maxWidthOrHeight: this.settings.maxImageWidthOrHeight,
			maxSizeMB: this.settings.maxImageCompressionSize,
			initialQuality: this.settings.imageCompressionQuality,
		});

		const fileBuffer = await compressedFile.arrayBuffer();
		const originalSize = filesize(file.size); // Input file size
		const newSize = filesize(compressedFile.size);

		new Notice(`Image compressed from ${originalSize} to ${newSize}`);

		return fileBuffer;
	}

	async pasteHandler(
		ev: ClipboardEvent | DragEvent | Event | null,
		editor: Editor,
		directFile?: File,
	): Promise<void> {
		if (ev?.defaultPrevented) {
			return;
		}

		const noteFile = this.app.workspace.getActiveFile();
		if (!noteFile || !noteFile.name) return;

		const fm = this.app.metadataCache.getFileCache(noteFile)?.frontmatter;
		const localUpload = fm?.localUpload ?? this.settings.localUpload;
		const uploadVideo = fm?.uploadVideo ?? this.settings.uploadVideo;
		const uploadAudio = fm?.uploadAudio ?? this.settings.uploadAudio;
		const uploadPdf = fm?.uploadPdf ?? this.settings.uploadPdf;

		let files: File[] = [];
		if (directFile) {
			files = [directFile];
		} else if (ev) {
			switch (ev.type) {
				case "paste":
					files = Array.from(
						(ev as ClipboardEvent).clipboardData?.files || [],
					);
					break;
				case "drop":
					if (
						!this.settings.uploadOnDrag &&
						!(fm && fm.uploadOnDrag)
					) {
						return;
					}
					files = Array.from(
						(ev as DragEvent).dataTransfer?.files || [],
					);
					break;
				case "input":
					files = Array.from(
						(ev.target as HTMLInputElement).files || [],
					);
					break;
			}
		}

		// Only prevent default and proceed if we have files to handle AND file is not ignored
		if (files.length > 0) {
			// Check if uploads should be ignored for this file AFTER we know there are files
			// but BEFORE we prevent default behavior
			if (this.shouldIgnoreCurrentFile()) {
				return; // Let default Obsidian behavior handle the files
			}

			if (ev) ev.preventDefault();
			new Notice("Uploading files...");

			// Remember cursor position before any changes
			const cursorPos = editor.getCursor();

			const uploads = files.map(async (file) => {
				let thisType = "";
				if (file.type.match(/video.*/) && uploadVideo) {
					thisType = "video";
				} else if (file.type.match(/audio.*/) && uploadAudio) {
					thisType = "audio";
				} else if (file.type.match(/application\/pdf/) && uploadPdf) {
					thisType = "pdf";
				} else if (file.type.match(/image.*/)) {
					thisType = "image";
				} else if (
					file.type.match(/presentation.*/) ||
					file.type.match(/powerpoint.*/)
				) {
					thisType = "ppt";
				}
				if (!thisType) {
					return;
				}

				// Process the file
				let buf = await file.arrayBuffer();
				const digest = await generateFileHash(new Uint8Array(buf));
				const newFileName = `${digest}.${file.name.split(".").pop()}`;

				// Determine folder
				let folder = "";
				if (localUpload) {
					folder =
						fm?.uploadFolder ?? this.settings.localUploadFolder;
				} else {
					folder = fm?.uploadFolder ?? this.settings.folder;
				}

			const currentDate = new Date();

			// Map file type to a folder name for the ${type} variable
			const typeFolderMap: Record<string, string> = {
				image: "images",
				video: "videos",
				audio: "audio",
				pdf: "pdfs",
				ppt: "docs",
			};
			const typeFolder = typeFolderMap[thisType] ?? "files";

			folder = folder
				.replace("${year}", currentDate.getFullYear().toString())
				.replace(
					"${month}",
					String(currentDate.getMonth() + 1).padStart(2, "0"),
				)
				.replace(
					"${day}",
					String(currentDate.getDate()).padStart(2, "0"),
				)
				.replace(
					"${basename}",
					noteFile.basename.replace(/ /g, "-"),
				)
				.replace("${type}", typeFolder);

				const key = folder ? `${folder}/${newFileName}` : newFileName;

				try {
					// Upload the file
					let url;

					// Image compression
					if (
						thisType === "image" &&
						this.settings.enableImageCompression
					) {
						buf = await this.compressImage(file);
						file = new File([buf], newFileName, {
							type: file.type,
						});
					}

					if (!localUpload) {
						url = await this.uploadFile(file, key);
					} else {
						await this.app.vault.adapter.writeBinary(
							key,
							new Uint8Array(buf),
						);
						url =
							this.app.vault.adapter instanceof FileSystemAdapter
								? this.app.vault.adapter.getFilePath(key)
								: key;
					}

					// Generate the markdown
					return wrapFileDependingOnType(url, thisType, "");
				} catch (error) {
					console.error(error);
					return `Error uploading file: ${error.message}`;
				}
			});

			try {
				// Wait for all uploads to complete
				const results = await Promise.all(uploads);

				// Filter out undefined results (from unsupported file types)
				const validResults = results.filter(
					(result) => result !== undefined,
				);

				// Insert all results at once at the cursor position
				if (validResults.length > 0) {
					// Use a safer approach to insert text
					const text = validResults.join("\n");

					// Use transaction API instead of replaceSelection
					editor.transaction({
						changes: [
							{
								from: cursorPos,
								text: text,
							},
						],
					});

					new Notice("All files uploaded successfully");
				}
			} catch (error) {
				console.error("Error during upload or insertion:", error);
				new Notice(`Error: ${error.message}`);
			}
		}
	}

	createS3Client(): void {
		// Don't create S3 client if region is not configured
		if (!this.settings.region) {
			return;
		}

		const apiEndpoint = this.settings.useCustomEndpoint
			? this.settings.customEndpoint
			: `https://s3.${this.settings.region}.amazonaws.com/`;
		this.settings.imageUrlPath = this.settings.useCustomImageUrl
			? this.settings.customImageUrl
			: this.settings.forcePathStyle
				? apiEndpoint + this.settings.bucket + "/"
				: apiEndpoint.replace("://", `://${this.settings.bucket}.`);

		if (this.settings.bypassCors) {
			this.s3 = new S3Client({
				region: this.settings.region,
				credentials: {
					// clientConfig: { region: this.settings.region },
					accessKeyId: this.settings.accessKey,
					secretAccessKey: this.settings.secretKey,
				},
				endpoint: apiEndpoint,
				forcePathStyle: this.settings.forcePathStyle,
				requestHandler: new ObsHttpHandler({ keepAlive: false }),
			});
		} else {
			this.s3 = new S3Client({
				region: this.settings.region,
				credentials: {
					// clientConfig: { region: this.settings.region },
					accessKeyId: this.settings.accessKey,
					secretAccessKey: this.settings.secretKey,
				},
				endpoint: apiEndpoint,
				forcePathStyle: this.settings.forcePathStyle,
				requestHandler: new ObsHttpHandler({ keepAlive: false }),
			});
		}
	}

	////////////////////////////////////////////////////////////////////////////
	// PDF.js inline preview
	////////////////////////////////////////////////////////////////////////////

	private pdfjsLoading: Promise<any> | null = null;
	private pdfDocCache = new Map<string, any>();
	private pdfObserver: MutationObserver | null = null;

	private async ensurePdfJs(): Promise<any> {
		if ((window as any).pdfjsLib) {
			return (window as any).pdfjsLib;
		}
		if (!this.pdfjsLoading) {
			this.pdfjsLoading = this.loadPdfJsInternal();
		}
		return this.pdfjsLoading;
	}

	private async loadPdfJsInternal(): Promise<any> {
		const libDir = `${this.app.vault.configDir}/plugins/${this.manifest.id}/libs/pdfjs`;
		const adapter = this.app.vault.adapter;
		const libPath = `${libDir}/pdf.min.js`;
		const workerPath = `${libDir}/pdf.worker.min.js`;
		try {
			if (!(await adapter.exists(libPath))) {
				await this.downloadPdfjs(libDir, libPath, workerPath);
			}
			const code = await adapter.read(libPath);
			const fn = new Function("window", code + "\nreturn window.pdfjsLib;");
			const lib = fn(window);
			(window as any).pdfjsLib = lib;
			const workerCode = await adapter.read(workerPath);
			const uint8 = new TextEncoder().encode(workerCode);
			let binary = "";
			for (let i = 0; i < uint8.length; i++) {
				binary += String.fromCharCode(uint8[i]);
			}
			lib.GlobalWorkerOptions.workerSrc =
				"data:application/javascript;base64," + btoa(binary);
			return lib;
		} catch (e) {
			this.pdfjsLoading = null;
			throw e;
		}
	}

	private async downloadPdfjs(
		libDir: string,
		libPath: string,
		workerPath: string,
	): Promise<void> {
		const adapter = this.app.vault.adapter;
		const version = "3.11.174";
		const cdns = [
			`https://cdn.jsdelivr.net/npm/pdfjs-dist@${version}/build`,
			`https://registry.npmmirror.com/pdfjs-dist/${version}/files/build`,
		];
		const files: Array<[string, string]> = [
			["pdf.min.js", libPath],
			["pdf.worker.min.js", workerPath],
		];
		try {
			await adapter.mkdir(libDir);
		} catch (e) {
			// ignore: adapter may create parent dirs automatically
		}
		for (const [name, dest] of files) {
			if (await adapter.exists(dest)) continue;
			let lastErr: unknown = null;
			let done = false;
			for (const cdn of cdns) {
				try {
					const resp = await requestUrl({ url: `${cdn}/${name}` });
					if (resp.status >= 200 && resp.status < 300) {
						await adapter.writeBinary(
							dest,
							new Uint8Array(resp.arrayBuffer),
						);
						done = true;
						break;
					}
				} catch (e) {
					lastErr = e;
				}
			}
			if (!done) {
				throw new Error(
					`Failed to download PDF.js (${name}): ${lastErr}`,
				);
			}
		}
	}

	private maybeRenderPdf(el: HTMLElement) {
		if (el.closest(".s3up-pdf-viewer")) return;
		const src =
			el.getAttribute("src") || (el as HTMLImageElement).src || "";
		if (/\.pdf(\?|#|$)/i.test(src)) {
			console.log("[S3PDF] img match:", src.slice(0, 90));
			this.renderPdfEmbed(el, src);
		}
	}

	private maybeRenderPdfEmbedContainer(el: HTMLElement) {
		if (
			el.closest(".s3up-pdf-viewer") ||
			el.querySelector(".s3up-pdf-viewer")
		)
			return;
		const src = el.getAttribute("src") || "";
		if (
			/^https?:\/\//i.test(src) &&
			/\.pdf(\?|#|$)/i.test(src) &&
			!el.dataset.s3upPdf
		) {
			console.log("[S3PDF] embed-container match:", src.slice(0, 90));
			this.renderPdfEmbed(el, src);
		}
	}

	private mediaUrlCache = new Map<string, string>();

	private cacheMediaUrl(url: string, value: string) {
		if (this.mediaUrlCache.size > 10) {
			const oldest = this.mediaUrlCache.keys().next().value;
			if (oldest) this.mediaUrlCache.delete(oldest);
		}
		this.mediaUrlCache.set(url, value);
	}

	private maybeProxyMedia(el: HTMLMediaElement) {
		const src = el.getAttribute("src") || "";
		if (!/^https?:\/\//i.test(src)) return;
		if (el.dataset.s3upMediaProxy) return;
		el.dataset.s3upMediaProxy = "1";
		const cached = this.mediaUrlCache.get(src);
		if (cached) {
			console.log("[S3PDF] media proxy cached hit:", src.slice(0, 90));
			el.src = cached;
			el.load?.();
			return;
		}
		console.log("[S3PDF] media proxy start:", src.slice(0, 90));
		const ext = src.split(".").pop()?.toLowerCase() || "";
		const mimeMap: Record<string, string> = {
			mp4: "video/mp4",
			webm: "video/webm",
			mov: "video/quicktime",
			mkv: "video/x-matroska",
			mp3: "audio/mpeg",
			m4a: "audio/mp4",
			wav: "audio/wav",
			ogg: "audio/ogg",
			flac: "audio/flac",
			aac: "audio/aac",
		};
		requestUrl({ url: src, method: "GET" })
			.then((resp) => {
				const mime =
					mimeMap[ext] ||
					resp.headers["content-type"] ||
					"application/octet-stream";
				console.log(
					"[S3PDF] media proxy done:",
					resp.status,
					resp.arrayBuffer.byteLength,
					"bytes,",
					mime,
				);
				const blob = new Blob([resp.arrayBuffer], { type: mime });
				const objectUrl = URL.createObjectURL(blob);
				this.cacheMediaUrl(src, objectUrl);
				el.src = objectUrl;
				el.load?.();
			})
			.catch((e) =>
				console.error("[S3PDF] media proxy failed:", e),
			);
	}

	private arrayBufferToBase64(buf: ArrayBuffer): string {
		const bytes = new Uint8Array(buf);
		let binary = "";
		const chunk = 0x8000;
		for (let i = 0; i < bytes.length; i += chunk) {
			binary += String.fromCharCode.apply(
				null,
				Array.from(bytes.subarray(i, i + chunk)) as unknown as number[],
			);
		}
		return btoa(binary);
	}

	private maybeProxyImage(img: HTMLImageElement) {
		const src = img.getAttribute("src") || "";
		if (!/^https?:\/\//i.test(src)) return;
		if (img.dataset.s3upImgProxy) return;
		img.dataset.s3upImgProxy = "1";
		const cached = this.mediaUrlCache.get(src);
		if (cached) {
			img.src = cached;
			return;
		}
		console.log("[S3PDF] img proxy start:", src.slice(0, 90));
		requestUrl({ url: src, method: "GET" })
			.then((resp) => {
				const bytes = resp.arrayBuffer.byteLength;
				if (bytes > 15 * 1024 * 1024) {
					console.warn(
						"[S3PDF] img too large to proxy:",
						bytes,
					);
					return;
				}
				const mime = resp.headers["content-type"] || "image/png";
				// CSP allows img-src app: data: - use a data URL
				const dataUrl =
					"data:" + mime + ";base64," + this.arrayBufferToBase64(resp.arrayBuffer);
				this.cacheMediaUrl(src, dataUrl);
				img.src = dataUrl;
				console.log("[S3PDF] img proxy done:", bytes, "bytes");
			})
			.catch((e) =>
				console.error("[S3PDF] img proxy failed:", e),
			);
	}

	private swapVideoToIframe(el: HTMLVideoElement, src: string) {
		console.log("[S3PDF] video -> streaming iframe:", src.slice(0, 90));
		// A sandboxed iframe navigation is not subject to the page CSP, so
		// the native Chromium media player streams the file with Range
		// support (no full download needed before playback).
		const iframe = document.createElement("iframe");
		iframe.src = src;
		iframe.setAttribute("allow", "autoplay; fullscreen");
		iframe.setAttribute(
			"style",
			"width:100%;aspect-ratio:16/9;height:auto;border:0;border-radius:6px;max-width:900px;display:block;margin:0 auto;",
		);
		el.replaceWith(iframe);
	}

	private tryStreamVideo(el: HTMLVideoElement) {
		const src =
			el.getAttribute("src") ||
			el.querySelector("source")?.getAttribute("src") ||
			"";
		if (!/^https?:\/\//i.test(src)) return;
		if (el.dataset.s3upStream) return;
		el.dataset.s3upStream = "1";
		// Path A: keep the remote src and let the element stream natively.
		// If the CSP (or anything else) blocks it, fall back to an iframe.
		let settled = false;
		const settle = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			el.removeEventListener("error", onError);
			if (!ok && el.isConnected) {
				this.swapVideoToIframe(el, src);
			}
		};
		const onError = () => settle(false);
		const timer = setTimeout(() => {
			settle(el.readyState >= 2);
		}, 4000);
		el.addEventListener("error", onError);
		el.addEventListener("loadeddata", () => settle(true), { once: true });
		// trigger a load attempt in case the element was created before src
		el.load?.();
	}

	private processDomRoot(root: HTMLElement) {
		const seen = new Set<Element>();
		const candidates: Element[] = [root];
		for (const el of Array.from(
			root.querySelectorAll("img, video, audio, [src], a[href]"),
		)) {
			candidates.push(el);
		}
		for (const el of candidates) {
			if (seen.has(el)) continue;
			seen.add(el);
			const tag = el.tagName;
			if (tag === "IMG") {
				const src =
					(el as HTMLImageElement).getAttribute("src") || "";
				if (/\.pdf(\?|#|$)/i.test(src)) {
					this.maybeRenderPdf(el as HTMLImageElement);
				} else {
					this.maybeProxyImage(el as HTMLImageElement);
				}
			} else if (tag === "VIDEO") {
				this.tryStreamVideo(el as unknown as HTMLVideoElement);
			} else if (tag === "AUDIO") {
				this.maybeProxyMedia(el as unknown as HTMLMediaElement);
			} else if (tag === "A") {
				// Reading mode renders ![](http://.../x.pdf) as a plain link.
				// Skip links inside our own viewer/fallback containers to
				// avoid render -> insert link -> re-render infinite loops.
				const anchor = el as HTMLAnchorElement;
				if (anchor.closest(".s3up-pdf-viewer, .s3up-pdf-fallback"))
					continue;
				const href = anchor.getAttribute("href") || "";
				if (
					/^https?:\/\//i.test(href) &&
					/\.pdf(\?|#|$)/i.test(href) &&
					!anchor.dataset.s3upPdf
				) {
					console.log("[S3PDF] link match:", href.slice(0, 90));
					this.renderPdfEmbed(anchor, href);
				}
			} else if (el.getAttribute("src")) {
				this.maybeRenderPdfEmbedContainer(el as HTMLElement);
			}
		}
	}

	private scanPdfImgs() {
		this.processDomRoot(document.body);
	}

	private setupPdfObserver() {
		if (this.pdfObserver) return;
		this.pdfObserver = new MutationObserver((mutations) => {
			for (const m of mutations) {
				for (const n of Array.from(m.addedNodes)) {
					if (n.nodeType !== 1) continue;
					const el = n as HTMLElement;
					this.processDomRoot(el);
				}
			}
		});
		this.pdfObserver.observe(document.body, {
			childList: true,
			subtree: true,
		});
		const rescan = () => {
			this.scanPdfImgs();
			setTimeout(() => this.scanPdfImgs(), 500);
			setTimeout(() => this.scanPdfImgs(), 3000);
		};
		rescan();
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", rescan),
		);
		this.registerEvent(this.app.workspace.on("layout-change", rescan));
	}

	private async renderPdfEmbed(
		mountPoint: HTMLElement,
		source: string,
		displayUrl?: string,
	) {
		const url = displayUrl || source;
		const openUrl = url;
		if (!url || mountPoint.dataset.s3upPdf) return;
		mountPoint.dataset.s3upPdf = "1";
		console.log(
			"[S3PDF] render start:",
			mountPoint.tagName,
			source.slice(0, 90),
		);

		const wrap = document.createElement("div");
		wrap.className = "s3up-pdf-viewer";

		const toolbar = document.createElement("div");
		toolbar.className = "s3up-pdf-toolbar";

		const pageBox = document.createElement("div");
		pageBox.className = "s3up-pdf-page";

		try {
			const lib = await this.ensurePdfJs();
			let pdf = this.pdfDocCache.get(source);
			if (!pdf) {
				let data: ArrayBuffer;
				if (/^blob:/i.test(source)) {
					// Reading mode: Obsidian serves remote media as blob URLs.
					const buf = await (await fetch(source)).arrayBuffer();
					// Verify this blob actually holds a PDF (blob imgs can be
					// ordinary remote images) - otherwise leave the img alone.
					const head = new Uint8Array(buf).subarray(0, 5);
					if (
						head[0] !== 0x25 ||
						head[1] !== 0x50 ||
						head[2] !== 0x44 ||
						head[3] !== 0x46
					) {
						return;
					}
					data = buf;
				} else {
					const resp = await requestUrl({ url: source, method: "GET" });
					data = resp.arrayBuffer;
				}
				pdf = await lib.getDocument({
					data: new Uint8Array(data),
				}).promise;
				if (!/^blob:/i.test(source)) {
					if (this.pdfDocCache.size > 5) {
						const oldest = this.pdfDocCache.keys().next().value;
						if (oldest) this.pdfDocCache.delete(oldest);
					}
					this.pdfDocCache.set(source, pdf);
				}
			}

			let pageNum = 1;
			const totalPages = pdf.numPages as number;

			const label = document.createElement("span");
			label.className = "s3up-pdf-pagelabel";

			const prevBtn = document.createElement("button");
			prevBtn.textContent = "‹";
			const nextBtn = document.createElement("button");
			nextBtn.textContent = "›";

			const openLink = document.createElement("a");
			openLink.textContent = "↗";
			openLink.href = openUrl;
			openLink.title = "Open original PDF";

			const updateLabel = () => {
				label.textContent = `${pageNum} / ${totalPages}`;
				prevBtn.disabled = pageNum <= 1;
				nextBtn.disabled = pageNum >= totalPages;
				zoomOutBtn.disabled = zoomIdx <= 0;
				zoomInBtn.disabled = zoomIdx >= zoomLevels.length - 1;
			};

			const zoomLevels = [50, 75, 100, 150, 200];
			let zoomIdx = 2;
			const zoomOutBtn = document.createElement("button");
			zoomOutBtn.textContent = "−";
			zoomOutBtn.title = "Zoom out";
			const zoomInBtn = document.createElement("button");
			zoomInBtn.textContent = "+";
			zoomInBtn.title = "Zoom in";

			const renderPage = async () => {
				const page = await pdf.getPage(pageNum);
				const viewport = page.getViewport({ scale: 1.5 });
				const canvas = document.createElement("canvas");
				canvas.width = Math.floor(viewport.width);
				canvas.height = Math.floor(viewport.height);
				canvas.style.width = `${zoomLevels[zoomIdx]}%`;
				canvas.style.height = "auto";
				canvas.style.display = "block";
				canvas.style.margin = "0 auto";
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("canvas 2d context unavailable");
				await page.render({ canvasContext: ctx, viewport }).promise;
				pageBox.empty();
				pageBox.appendChild(canvas);
				updateLabel();
			};

			zoomOutBtn.onclick = async () => {
				if (zoomIdx > 0) {
					zoomIdx--;
					await renderPage();
				}
			};
			zoomInBtn.onclick = async () => {
				if (zoomIdx < zoomLevels.length - 1) {
					zoomIdx++;
					await renderPage();
				}
			};

			prevBtn.onclick = async () => {
				if (pageNum > 1) {
					pageNum--;
					await renderPage();
				}
			};
			nextBtn.onclick = async () => {
				if (pageNum < totalPages) {
					pageNum++;
					await renderPage();
				}
			};

			toolbar.appendChild(prevBtn);
			toolbar.appendChild(label);
			toolbar.appendChild(nextBtn);
			toolbar.appendChild(zoomOutBtn);
			toolbar.appendChild(zoomInBtn);
			toolbar.appendChild(openLink);
			wrap.appendChild(toolbar);
			wrap.appendChild(pageBox);

			if (
				mountPoint.tagName === "IMG" ||
				mountPoint.tagName === "A" ||
				mountPoint.tagName === "IFRAME"
			) {
				mountPoint.replaceWith(wrap);
			} else {
				mountPoint.empty();
				mountPoint.appendChild(wrap);
			}
			// Embed containers (e.g. .image-wrapper) collapse to zero width
			// once their img is replaced; the 1s self-check + rescue below
			// handles that in-place. Here we only clear inline size limits -
			// do NOT replace containers during rendering: post-processor
			// elements may still be detached, and CM6 widgets must not be
			// restructured from the render path.
			const embedHost = wrap.closest(
				".internal-embed, .image-embed, .external-embed, .image-wrapper, .media-embed",
			) as HTMLElement | null;
			if (embedHost) {
				embedHost.style.width = "";
				embedHost.style.maxWidth = "";
				embedHost.style.height = "";
				embedHost.style.maxHeight = "";
			}
			wrap.style.width = "100%";
			wrap.style.display = "block";
			wrap.style.minHeight = "60px";
			await renderPage();
			console.log("[S3PDF] render OK:", url.slice(0, 90));
			// self-check one second later: is the mounted view actually
			// visible? If not, rescue it by moving it to the nearest
			// visible block ancestor.
			const wrapRef = wrap;
			const selfCheck = (attemptRescue: boolean) => {
				const rect = wrapRef.getBoundingClientRect();
				if (rect.width > 10 && rect.height > 10) {
					console.log(
						"[S3PDF] self-check OK:",
						Math.round(rect.width),
						"x",
						Math.round(rect.height),
					);
					return;
				}
				const parent = wrapRef.parentElement;
				const parentDisplay = parent
					? getComputedStyle(parent).display
					: "none";
				console.log(
					"[S3PDF] self-check FAIL:",
					JSON.stringify({
						connected: wrapRef.isConnected,
						rect: [
							Math.round(rect.width),
							Math.round(rect.height),
						],
						parent: parent
							? parent.tagName + "." + parent.className
							: null,
						parentDisplay,
					}),
				);
				if (attemptRescue) {
					// preferred: replace the nearest zero-sized host in
					// place (e.g. a collapsed .image-wrapper) so the view
					// stays at its original position in the note
					let zeroHost: HTMLElement | null = null;
					let host: HTMLElement | null = wrapRef.parentElement;
					while (host && host !== document.body) {
						if (
							host.offsetWidth < 10 ||
							host.offsetHeight < 10
						) {
							zeroHost = host;
							break;
						}
						host = host.parentElement;
					}
					if (zeroHost) {
						console.log(
							"[S3PDF] rescue: replacing zero-sized host",
							zeroHost.tagName,
							zeroHost.className,
						);
						zeroHost.replaceWith(wrapRef);
						setTimeout(() => selfCheck(false), 500);
						return;
					}
					let anchor: HTMLElement | null = null;
					host = wrapRef.parentElement;
					while (host && host !== document.body) {
						if (
							host.offsetWidth > 10 &&
							host.offsetHeight > 10
						) {
							anchor = host;
							break;
						}
						host = host.parentElement;
					}
					if (anchor && wrapRef.parentElement !== anchor) {
						console.log(
							"[S3PDF] rescue: moving viewer into",
							anchor.tagName,
							anchor.className,
						);
						anchor.appendChild(wrapRef);
						setTimeout(() => selfCheck(false), 500);
					} else if (!anchor) {
						console.error(
							"[S3PDF] rescue failed: no visible ancestor",
						);
						new Notice(
							"PDF 视图不可见且找不到可见容器，请发送控制台 [S3PDF] 日志",
							8000,
						);
					}
				}
			};
			setTimeout(() => selfCheck(true), 1000);
		} catch (e) {
			console.error("[S3ImageUploader] PDF render failed:", e);
			const box = document.createElement("p");
			box.className = "s3up-pdf-fallback";
			const a = document.createElement("a");
			a.href = url;
			a.textContent = url;
			box.appendChild(a);
			if (mountPoint.tagName === "IMG" || mountPoint.tagName === "A") {
				mountPoint.replaceWith(box);
			} else {
				mountPoint.appendChild(box);
			}
		}
	}

	////////////////////////////////////////////////////////////////////////////
	// Remote file deletion when links/notes are removed
	////////////////////////////////////////////////////////////////////////////

	private contentSnapshot = new Map<string, string>();
	private pendingDeletes = new Map<string, ReturnType<typeof setTimeout>>();

	private managedUrlPrefixes(): string[] {
		const prefixes: string[] = [];
		for (const base of [
			this.settings.imageUrlPath,
			this.settings.customImageUrl,
			this.settings.customEndpoint
				? this.settings.customEndpoint.replace(/\/?$/, "/") +
					this.settings.bucket +
					"/"
				: "",
		]) {
			if (base && !prefixes.includes(base)) prefixes.push(base);
		}
		return prefixes;
	}

	private extractManagedUrls(content: string): string[] {
		const urls: string[] = [];
		const prefixes = this.managedUrlPrefixes();
		if (prefixes.length === 0) return urls;
		const re = /https?:\/\/[^\s)"'<>`]+/gi;
		let m: RegExpExecArray | null;
		while ((m = re.exec(content)) !== null) {
			let u = m[0].replace(/[.,;:!?)\]]+$/, "");
			if (u.includes("?")) u = u.split("?")[0];
			if (
				prefixes.some((p) => u.startsWith(p)) &&
				!urls.includes(u)
			) {
				urls.push(u);
			}
		}
		return urls;
	}

	private resolveRemoteKey(url: string): string | null {
		for (const base of this.managedUrlPrefixes()) {
			if (url.startsWith(base)) {
				return decodeURIComponent(url.slice(base.length));
			}
		}
		return null;
	}

	private async checkRemovedLinks(file: TFile) {
		const content = await this.app.vault.read(file);
		const prev = this.contentSnapshot.get(file.path);
		this.contentSnapshot.set(file.path, content);
		if (prev === undefined) return; // first snapshot only
		if (!this.settings.deleteRemoteFilesOnLinkRemoval) return;
		if (content === prev) return;
		const prevUrls = this.extractManagedUrls(prev);
		const curUrls = new Set(this.extractManagedUrls(content));
	 for (const url of prevUrls) {
			if (!curUrls.has(url)) {
				this.scheduleRemoteDelete(url);
			}
		}
	}

	private snapshotFileContent(file: TFile) {
		this.app.vault.read(file).then((content) => {
			if (!this.contentSnapshot.has(file.path)) {
				this.contentSnapshot.set(file.path, content);
			}
		});
	}

	private handleFileRemoved(file: TFile) {
		if (!this.settings.deleteRemoteFilesOnLinkRemoval) return;
		const content = this.contentSnapshot.get(file.path);
		if (!content) return;
		this.contentSnapshot.delete(file.path);
		for (const url of this.extractManagedUrls(content)) {
			this.scheduleRemoteDelete(url);
		}
	}

	private scheduleRemoteDelete(url: string) {
		if (this.pendingDeletes.has(url)) return;
		console.log("[S3DEL] scheduled (10s grace):", url.slice(0, 90));
		const timer = setTimeout(async () => {
			this.pendingDeletes.delete(url);
			try {
				// re-check the whole vault: never delete a file that is
				// still referenced by any other note
				for (const f of this.app.vault.getMarkdownFiles()) {
					const c = await this.app.vault.cachedRead(f);
					if (c.includes(url)) {
						console.log(
							"[S3DEL] still referenced, skip:",
							url.slice(0, 90),
						);
						return;
					}
				}
				await this.deleteRemoteObject(url);
			} catch (e) {
				console.error("[S3DEL] failed:", e);
				new Notice(`远程文件删除失败: ${(e as Error).message}`, 5000);
			}
		}, 10000);
		this.pendingDeletes.set(url, timer);
	}

	private async deleteRemoteObject(url: string) {
		if (!this.s3) throw new Error("S3 client not configured");
		const key = this.resolveRemoteKey(url);
		if (!key) {
			console.log("[S3DEL] skip (not a managed url):", url.slice(0, 90));
			return;
		}
		await this.s3.send(
			new DeleteObjectCommand({
				Bucket: this.settings.bucket,
				Key: key,
			}),
		);
		console.log("[S3DEL] deleted:", key);
		new Notice(`已删除远程文件: ${key}`, 5000);
	}

	async onload() {
		await this.loadSettings();

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new S3UploaderSettingTab(this.app, this));

		this.createS3Client();

		// Inline PDF preview: replace ![](http://.../x.pdf) embeds with a
		// PDF.js rendered viewer (works offline, no Google dependency).
		// Reading mode goes through the post processor, while live preview
		// embeds are caught by a MutationObserver.
		this.registerMarkdownPostProcessor(async (el, ctx) => {
			const imgs = Array.from(el.querySelectorAll("img"));
			const links = Array.from(el.querySelectorAll("a[href]"));
			const media = Array.from(el.querySelectorAll("video, audio"));
			if (imgs.length + links.length + media.length > 0) {
				console.log(
					"[S3PDF] postproc:",
					el.tagName,
					"imgs:",
					imgs.length,
					"links:",
					links.length,
					"media:",
					media.length,
				);
			}
			// covers: http pdf imgs, video/audio proxy, internal-embed src
			this.processDomRoot(el as unknown as HTMLElement);
			// Reading mode: Obsidian rewrites remote media to blob: URLs, so
			// recover the real PDF URL from the note source (CloudAttach-style)
			// and render from the blob data directly.
			const blobImgs = imgs.filter(
				(img) =>
					!img.closest(".s3up-pdf-viewer") &&
					(img.getAttribute("src") || "").startsWith("blob:"),
			);
			if (blobImgs.length === 0 || !ctx.sourcePath) return;
			const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
			if (!file || !(file instanceof TFile)) return;
			const content = await this.app.vault.cachedRead(file);
			const pdfUrls: string[] = [];
			const re = /!?\[([^\]]*)\]\(([^)\s]+)\)/gi;
			let m: RegExpExecArray | null;
			while ((m = re.exec(content)) !== null) {
				if (/\.pdf(\?|#|$)/i.test(m[2])) {
					pdfUrls.push(m[2]);
				}
			}
			blobImgs.forEach((img, idx) => {
				if (idx < pdfUrls.length) {
					this.renderPdfEmbed(
						img as HTMLImageElement,
						img.getAttribute("src") || "",
						pdfUrls[idx],
					);
				}
			});
		});
		this.setupPdfObserver();

		// Reliable PDF embed in both reading mode and live preview:
		// ```pdfjs
		// http://host/bucket/path/file.pdf
		// ```
		this.registerMarkdownCodeBlockProcessor("pdfjs", (source, el) => {
			const url = source.trim();
			if (/^https?:\/\//i.test(url) && /\.pdf(\?|#|$)/i.test(url)) {
				this.renderPdfEmbed(el, url);
			}
		});

		this.addCommand({
			id: "upload-image",
			name: "Upload image",
			icon: "image-plus",
			mobileOnly: false,
			editorCallback: (editor) => {
				const input = document.createElement("input");
				input.type = "file";
				input.oninput = (event) => {
					if (!event.target) return;
					this.pasteHandler(event, editor);
				};
				input.click();
				input.remove(); // delete element
			},
		});

		this.pasteFunction = (
			event: ClipboardEvent | DragEvent,
			editor: Editor,
		) => {
			this.pasteHandler(event, editor);
		};

		this.registerEvent(
			this.app.workspace.on("editor-paste", this.pasteFunction),
		);

		this.registerEvent(
			this.app.workspace.on("editor-drop", this.pasteFunction),
		);

		// Remote file deletion sync: snapshot note contents so we can diff
		// removed remote links, then delete the remote objects (with a
		// whole-vault reference re-check to avoid deleting shared files).
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (file instanceof TFile && file.extension === "md") {
					this.snapshotFileContent(file);
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "md") {
					this.checkRemovedLinks(file);
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (file instanceof TFile) this.handleFileRemoved(file);
			}),
		);
		this.registerEvent(
			(this.app.vault as any).on("trash", (file: TFile) => {
				this.handleFileRemoved(file);
			}) as ReturnType<typeof this.app.vault.on>,
		);
		this.registerEvent(
			this.app.workspace.on("editor-drop", this.pasteFunction),
		);
		// Add mobile-specific event monitoring
		this.registerEvent(
			this.app.vault.on("create", async (file) => {
				// Allow disabling this handler to prevent unwanted uploads from sync/external processes
				if (this.settings.disableAutoUploadOnCreate) return;
				if (!(file instanceof TFile)) return;
				if (!file.path.match(/\.(jpg|jpeg|png|gif|webp)$/i)) return;

				const activeView =
					this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!activeView) return;

				// Check if uploads should be ignored for the current file
				if (this.shouldIgnoreCurrentFile()) {
					return; // Don't process the file, let Obsidian handle it normally
				}

				try {
					const fileContent = await this.app.vault.readBinary(file);
					const newFile = new File([fileContent], file.name, {
						type: `image/${file.extension}`,
					});

					// Do the upload
					await this.pasteHandler(null, activeView.editor, newFile);

					// Small delay to ensure editor content is updated
					await new Promise((resolve) => setTimeout(resolve, 50));

					// Now remove the original link if it exists
					const content = activeView.editor.getValue();
					// Check if the "Use [[Wikilinks]]" option is disabled
					const obsidianLink = (this.app.vault as any).getConfig(
						"useMarkdownLinks",
					)
						? `![](${file.name.split(" ").join("%20")})`
						: `![[${file.name}]]`; // Exact pattern we want to find
					const position = content.indexOf(obsidianLink);

					if (position !== -1) {
						const from = activeView.editor.offsetToPos(position);
						const to = activeView.editor.offsetToPos(
							position + obsidianLink.length,
						);
						activeView.editor.replaceRange("", from, to);
					} else {
						new Notice(`Failed to find: ${obsidianLink}`);
					}

					await this.app.vault.delete(file);
				} catch (error) {
					new Notice(`Error processing file: ${error.message}`);
				}
			}),
		);
	}

	onunload() {}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData(),
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class S3UploaderSettingTab extends PluginSettingTab {
	plugin: S3UploaderPlugin;
	// Add properties to store compression setting elements
	private compressionSizeSettings: Setting;
	private compressionQualitySettings: Setting;
	private compressionDimensionSettings: Setting;

	constructor(app: App, plugin: S3UploaderPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/**
	 * Toggle visibility of compression settings
	 * @param show Whether to show the compression settings
	 */
	private toggleCompressionSettings(show: boolean): void {
		if (
			this.compressionSizeSettings &&
			this.compressionQualitySettings &&
			this.compressionDimensionSettings
		) {
			const displayStyle = show ? "" : "none";
			this.compressionSizeSettings.settingEl.style.display = displayStyle;
			this.compressionQualitySettings.settingEl.style.display =
				displayStyle;
			this.compressionDimensionSettings.settingEl.style.display =
				displayStyle;
		}
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		containerEl.createEl("h2", { text: "Settings for S3 Image Uploader" });

		containerEl.createEl("br");

		const coffeeDiv = containerEl.createDiv("coffee");
		const coffeeLink = coffeeDiv.createEl("a", {
			href: "https://www.buymeacoffee.com/jvsteiner",
		});
		const coffeeImg = coffeeLink.createEl("img", {
			attr: {
				src: "https://cdn.buymeacoffee.com/buttons/v2/default-blue.png",
			},
		});
		coffeeImg.height = 45;
		containerEl.createEl("br");

		new Setting(containerEl)
			.setName("AWS Access Key ID")
			.setDesc("AWS access key ID for a user with S3 access.")
			.addText((text) => {
				wrapTextWithPasswordHide(text);
				text.setPlaceholder("access key")
					.setValue(this.plugin.settings.accessKey)
					.onChange(async (value) => {
						this.plugin.settings.accessKey = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("AWS Secret Key")
			.setDesc("AWS secret key for that user.")
			.addText((text) => {
				wrapTextWithPasswordHide(text);
				text.setPlaceholder("secret key")
					.setValue(this.plugin.settings.secretKey)
					.onChange(async (value) => {
						this.plugin.settings.secretKey = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Region")
			.setDesc("AWS region of the S3 bucket.")
			.addText((text) =>
				text
					.setPlaceholder("aws region")
					.setValue(this.plugin.settings.region)
					.onChange(async (value) => {
						this.plugin.settings.region = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("S3 Bucket")
			.setDesc("S3 bucket name.")
			.addText((text) =>
				text
					.setPlaceholder("bucket name")
					.setValue(this.plugin.settings.bucket)
					.onChange(async (value) => {
						this.plugin.settings.bucket = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Bucket folder")
			.setDesc(
				"Optional folder in s3 bucket. Support the use of ${year}, ${month}, ${day}, ${basename} and ${type} variables. ${type} maps the file type to a folder: images, videos, audio, pdfs.",
			)
			.addText((text) =>
				text
					.setPlaceholder("folder")
					.setValue(this.plugin.settings.folder)
					.onChange(async (value) => {
						this.plugin.settings.folder = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Upload on drag")
			.setDesc(
				"Upload drag and drop images as well as pasted images. To override this setting on a per-document basis, you can add `uploadOnDrag: true` to YAML frontmatter of the note.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.uploadOnDrag)
					.onChange(async (value) => {
						this.plugin.settings.uploadOnDrag = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Upload video files")
			.setDesc(
				"Upload videos. To override this setting on a per-document basis, you can add `uploadVideo: true` to YAML frontmatter of the note.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.uploadVideo)
					.onChange(async (value) => {
						this.plugin.settings.uploadVideo = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Upload audio files")
			.setDesc(
				"Upload audio files. To override this setting on a per-document basis, you can add `uploadAudio: true` to YAML frontmatter of the note.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.uploadAudio)
					.onChange(async (value) => {
						this.plugin.settings.uploadAudio = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Upload pdf files")
			.setDesc(
				"Upload and embed PDF files. To override this setting on a per-document basis, you can add `uploadPdf: true` to YAML frontmatter of the note. Local uploads are not supported for PDF files.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.uploadPdf)
					.onChange(async (value) => {
						this.plugin.settings.uploadPdf = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Copy to local folder")
			.setDesc(
				"Copy images to local folder instead of s3. To override this setting on a per-document basis, you can add `localUpload: true` to YAML frontmatter of the note.  This will copy the images to a folder in your local file system, instead of s3.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.localUpload)
					.onChange(async (value) => {
						this.plugin.settings.localUpload = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Local folder")
			.setDesc(
				'Local folder to save images, instead of s3. To override this setting on a per-document basis, you can add `uploadFolder: "myFolder"` to YAML frontmatter of the note.  This affects only local uploads.',
			)
			.addText((text) =>
				text
					.setPlaceholder("folder")
					.setValue(this.plugin.settings.localUploadFolder)
					.onChange(async (value) => {
						this.plugin.settings.localUploadFolder = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Use custom endpoint")
			.setDesc("Use the custom api endpoint below.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.useCustomEndpoint)
					.onChange(async (value) => {
						this.plugin.settings.useCustomEndpoint = value;
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Custom S3 Endpoint")
			.setDesc(
				"Optionally set a custom endpoint for any S3 compatible storage provider.",
			)
			.addText((text) =>
				text
					.setPlaceholder("https://s3.myhost.com/")
					.setValue(this.plugin.settings.customEndpoint)
					.onChange(async (value) => {
						value = value.match(/^https?:\/\//) // Force to start http(s)://
							? value
							: "https://" + value;
						value = value.replace(/([^/])$/, "$1/"); // Force to end with slash
						this.plugin.settings.customEndpoint = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("S3 Path Style URLs")
			.setDesc(
				"Advanced option to force using (legacy) path-style s3 URLs (s3.myhost.com/bucket) instead of the modern AWS standard host-style (bucket.s3.myhost.com).",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.forcePathStyle)
					.onChange(async (value) => {
						this.plugin.settings.forcePathStyle = value;
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Use custom image URL")
			.setDesc("Use the custom image URL below.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.useCustomImageUrl)
					.onChange(async (value) => {
						this.plugin.settings.useCustomImageUrl = value;
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Custom Image URL")
			.setDesc(
				"Advanced option to force inserting custom image URLs. This option is helpful if you are using CDN.",
			)
			.addText((text) =>
				text
					.setValue(this.plugin.settings.customImageUrl)
					.onChange(async (value) => {
						value = value.match(/^https?:\/\//) // Force to start http(s)://
							? value
							: "https://" + value;
						value = value.replace(/([^/])$/, "$1/"); // Force to end with slash
						this.plugin.settings.customImageUrl = value.trim();
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Bypass local CORS check")
			.setDesc(
				"Bypass local CORS preflight checks - it might work on later versions of Obsidian.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.bypassCors)
					.onChange(async (value) => {
						this.plugin.settings.bypassCors = value;
						this.plugin.createS3Client();
						await this.plugin.saveSettings();
					});
			});
		new Setting(containerEl)
			.setName("Query String Key")
			.setDesc("Appended to the end of the URL. Optional")
			.addText((text) =>
				text
					.setPlaceholder("Empty means no query string key")
					.setValue(this.plugin.settings.queryStringKey)
					.onChange(async (value) => {
						this.plugin.settings.queryStringKey = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Query String Value")
			.setDesc("Appended to the end of the URL. Optional")
			.addText((text) =>
				text
					.setPlaceholder("Empty means no query string value")
					.setValue(this.plugin.settings.queryStringValue)
					.onChange(async (value) => {
						this.plugin.settings.queryStringValue = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Enable Image Compression")
			.setDesc("This will reduce the size of images before uploading.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.enableImageCompression)
					.onChange(async (value) => {
						this.plugin.settings.enableImageCompression = value;
						await this.plugin.saveSettings();

						// Show or hide compression settings based on toggle value
						this.toggleCompressionSettings(value);
					});
			});

		// Always create the compression settings, but control visibility
		this.compressionSizeSettings = new Setting(containerEl)
			.setName("Max Image Size")
			.setDesc(
				"Maximum size of the image after compression in MB. Default is 1MB.",
			)
			.addText((text) =>
				text
					.setPlaceholder("1")
					.setValue(
						this.plugin.settings.maxImageCompressionSize.toString(),
					)
					.onChange(async (value) => {
						// It must be a number, it must be greater than 0
						const newValue = parseFloat(value);
						if (isNaN(newValue) || newValue <= 0) {
							new Notice(
								"Max Image Compression Size must be a number greater than 0",
							);
							return;
						}

						this.plugin.settings.maxImageCompressionSize = newValue;
						await this.plugin.saveSettings();
					}),
			);

		this.compressionQualitySettings = new Setting(containerEl)
			.setName("Image Compression Quality")
			.setDesc(
				"Maximum quality of the image after compression. Default is 0.7.",
			)
			.addSlider((slider) => {
				slider.setDynamicTooltip();
				slider.setLimits(0.0, 1.0, 0.05);
				slider.setValue(this.plugin.settings.imageCompressionQuality);
				slider.onChange(async (value) => {
					this.plugin.settings.imageCompressionQuality = value;
					await this.plugin.saveSettings();
				});
			});

		this.compressionDimensionSettings = new Setting(containerEl)
			.setName("Max Image Width or Height")
			.setDesc(
				"Maximum width or height of the image after compression. Default is 4096px.",
			)
			.addText((text) =>
				text
					.setPlaceholder("4096")
					.setValue(
						this.plugin.settings.maxImageWidthOrHeight.toString(),
					)
					.onChange(async (value) => {
						const parsedValue = parseInt(value);

						if (isNaN(parsedValue) || parsedValue <= 0) {
							new Notice(
								"Max Image Width or Height must be a number greater than 0",
							);
							return;
						}

						this.plugin.settings.maxImageWidthOrHeight =
							parsedValue;
						await this.plugin.saveSettings();
					}),
			);

		// Set initial visibility based on current settings
		this.toggleCompressionSettings(
			this.plugin.settings.enableImageCompression,
		);

		new Setting(containerEl)
			.setName("Disable auto-upload on file create")
			.setDesc(
				"Disable automatic upload when image files are created in the vault (e.g., via sync or external processes). Paste and drag-drop uploads will still work. Enable this if you experience unwanted uploads on startup or when using cloud sync.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.disableAutoUploadOnCreate)
					.onChange(async (value) => {
						this.plugin.settings.disableAutoUploadOnCreate = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Delete remote files when links are removed")
			.setDesc(
				"When a remote link is deleted from a note (or the note itself is deleted), the remote object is deleted as well after a 10 second grace period. The whole vault is re-checked first, so files still referenced by other notes are kept. Undo within 10 seconds to keep the remote file.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(
						this.plugin.settings
							.deleteRemoteFilesOnLinkRemoval,
					)
					.onChange(async (value) => {
						this.plugin.settings.deleteRemoteFilesOnLinkRemoval =
							value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Ignore Pattern")
			.setDesc(
				"Glob pattern to ignore files/folders. Use * for any characters, ** for any path, ? for single character. Separate multiple patterns with commas. Example: 'private/*, **/drafts/**, temp*'",
			)
			.addText((text) =>
				text
					.setPlaceholder("private/*, **/drafts/**")
					.setValue(this.plugin.settings.ignorePattern)
					.onChange(async (value) => {
						this.plugin.settings.ignorePattern = value.trim();
						await this.plugin.saveSettings();
					}),
			);
	}
}

const wrapTextWithPasswordHide = (text: TextComponent) => {
	const hider = text.inputEl.insertAdjacentElement(
		"beforebegin",
		createSpan(),
	);
	if (!hider) {
		return;
	}
	setIcon(hider as HTMLElement, "eye-off");

	hider.addEventListener("click", () => {
		const isText = text.inputEl.getAttribute("type") === "text";
		if (isText) {
			setIcon(hider as HTMLElement, "eye-off");
			text.inputEl.setAttribute("type", "password");
		} else {
			setIcon(hider as HTMLElement, "eye");
			text.inputEl.setAttribute("type", "text");
		}
		text.inputEl.focus();
	});
	text.inputEl.setAttribute("type", "password");
	return text;
};

const wrapFileDependingOnType = (
	location: string,
	type: string,
	localBase: string,
) => {
	const srcPrefix = localBase ? "file://" + localBase + "/" : "";

	if (type === "image") {
		return `![image](${location})`;
	} else if (type === "video") {
		// rendered as a native <video> first; the plugin's renderer swaps it
		// to a streaming iframe automatically if the remote src is blocked
		return `<video src="${srcPrefix}${location}" controls></video>`;
	} else if (type === "audio") {
		return `<audio src="${srcPrefix}${location}" controls />`;
	} else if (type === "pdf") {
		if (localBase) {
			throw new Error("PDFs cannot be embedded in local mode");
		}
		// Rendered reliably in both reading mode and live preview via the
		// pdfjs code block processor registered by this plugin
		return "```pdfjs\n" + location + "\n```";
	} else if (type === "ppt") {
		return `<iframe
	    src='https://view.officeapps.live.com/op/embed.aspx?src=${location}'
	    width='100%' height='600px' frameborder='0'>
	  </iframe>`;
	} else {
		throw new Error("Unknown file type");
	}
};

////////////////////////////////////////////////////////////////////////////////
// special handler using Obsidian requestUrl
////////////////////////////////////////////////////////////////////////////////

/**
 * This is close to origin implementation of FetchHttpHandler
 * https://github.com/aws/aws-sdk-js-v3/blob/main/packages/fetch-http-handler/src/fetch-http-handler.ts
 * that is released under Apache 2 License.
 * But this uses Obsidian requestUrl instead.
 */
class ObsHttpHandler extends FetchHttpHandler {
	requestTimeoutInMs: number | undefined;
	constructor(options?: FetchHttpHandlerOptions) {
		super(options);
		this.requestTimeoutInMs =
			options === undefined ? undefined : options.requestTimeout;
	}
	async handle(
		request: HttpRequest,
		{ abortSignal }: HttpHandlerOptions = {},
	): Promise<{ response: HttpResponse }> {
		if (abortSignal?.aborted) {
			const abortError = new Error("Request aborted");
			abortError.name = "AbortError";
			return Promise.reject(abortError);
		}

		let path = request.path;
		if (request.query) {
			const queryString = buildQueryString(request.query);
			if (queryString) {
				path += `?${queryString}`;
			}
		}

		const { port, method } = request;
		const url = `${request.protocol}//${request.hostname}${
			port ? `:${port}` : ""
		}${path}`;
		const body =
			method === "GET" || method === "HEAD" ? undefined : request.body;

		const transformedHeaders: Record<string, string> = {};
		for (const key of Object.keys(request.headers)) {
			const keyLower = key.toLowerCase();
			if (keyLower === "host" || keyLower === "content-length") {
				continue;
			}
			transformedHeaders[keyLower] = request.headers[key];
		}

		let contentType: string | undefined = undefined;
		if (transformedHeaders["content-type"] !== undefined) {
			contentType = transformedHeaders["content-type"];
		}

		let transformedBody: string | ArrayBuffer | undefined = body;
		if (ArrayBuffer.isView(body)) {
			transformedBody = bufferToArrayBuffer(body);
		}

		const param: RequestUrlParam = {
			body: transformedBody,
			headers: transformedHeaders,
			method: method,
			url: url,
			contentType: contentType,
		};

		const raceOfPromises = [
			requestUrl(param).then((rsp) => {
				const headers = rsp.headers;
				const headersLower: Record<string, string> = {};
				for (const key of Object.keys(headers)) {
					headersLower[key.toLowerCase()] = headers[key];
				}
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(rsp.arrayBuffer));
						controller.close();
					},
				});
				return {
					response: new HttpResponse({
						headers: headersLower,
						statusCode: rsp.status,
						body: stream,
					}),
				};
			}),
			requestTimeout(this.requestTimeoutInMs),
		];

		if (abortSignal) {
			raceOfPromises.push(
				new Promise<never>((resolve, reject) => {
					abortSignal.onabort = () => {
						const abortError = new Error("Request aborted");
						abortError.name = "AbortError";
						reject(abortError);
					};
				}),
			);
		}
		return Promise.race(raceOfPromises);
	}
}

const bufferToArrayBuffer = (b: Buffer | Uint8Array | ArrayBufferView) => {
	return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

async function generateFileHash(data: Uint8Array): Promise<string> {
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	const hashHex = hashArray
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return hashHex.slice(0, 32); // Truncate to same length as MD5 for compatibility
}

/**
 * Check if a file path matches a glob pattern using minimatch
 * Supports standard glob patterns: *, **, ?, etc.
 */
function matchesGlobPattern(filePath: string, pattern: string): boolean {
	if (!pattern || pattern.trim() === "") {
		return false;
	}

	// Split patterns by comma to support multiple patterns
	const patterns = pattern.split(",").map((p) => p.trim());

	return patterns.some((p) => {
		return minimatch(filePath, p);
	});
}
