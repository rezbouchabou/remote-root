const vscode = require("vscode");
const { execFile } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");

// ============================================================================
// CONFIGURATION AND CONSTANTS
// ============================================================================
let outputChannel = null;
const ROOT_FILE_SCHEME = "remote-root";
const MAX_ROOT_FILE_SIZE = 10 * 1024 * 1024;
const isMacOS = os.platform() === "darwin";
const supportsChattr = os.platform() === "linux";
let rootFileChangeEmitter = null;

const getOutputChannel = () => {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel("Remote Root", "log");
    }
    return outputChannel;
};

const log = (message, level = "INFO") => {
    const channel = getOutputChannel();
    const timestamp = new Date().toLocaleTimeString();
    channel.appendLine(`[${timestamp}] [${level}] ${message}`);
};

const getTimeout = () => {
    const config = vscode.workspace.getConfiguration("remote-root");
    const seconds = config.get("timeout", 60);
    return Math.max(10, Math.min(300, seconds)) * 1000;
};

const getSudoCommand = () => vscode.workspace.getConfiguration("remote-root").get("command", "sudo");
const getErrorMessage = (err) => err instanceof Error ? err.message : String(err);
const isCancellation = (err) => err instanceof vscode.CancellationError;

const showOperationSuccess = (message) => {
    vscode.window.showInformationMessage(message);
};

const countItems = (count) => `${count} ${count === 1 ? "item" : "items"}`;

const showOperationError = (operation, err) => {
    if (isCancellation(err)) return;
    const message = getErrorMessage(err);
    log(`${operation} failed: ${message}`, "ERROR");
    vscode.window.showErrorMessage(`${operation} failed: ${message}`);
};

const getSudoErrorMessage = (stderr, exitCode, command) => {
    const details = stderr
        .replace(/\[remote-root\] password for [^:\n]+:\s*/gi, "")
        .trim();
    const normalized = details.toLowerCase();

    if (normalized.includes("not in the sudoers") ||
        normalized.includes("not allowed to execute")) {
        return "This Remote - SSH account is not allowed to use sudo for this operation. Ask the server administrator to grant the required sudo permissions.";
    }

    if (normalized.includes("incorrect password") ||
        normalized.includes("sorry, try again") ||
        normalized.includes("authentication failure")) {
        return "Sudo rejected the password. Enter the password for your Remote - SSH account and try again.";
    }

    if (normalized.includes("a password is required") ||
        normalized.includes("no password was provided")) {
        return "Sudo requires a password but did not receive one. Check that the configured privilege command supports the interactive -S password prompt.";
    }

    if (normalized.includes("must have a tty") ||
        normalized.includes("a terminal is required")) {
        return "The server requires a TTY for sudo, which is not available to this extension. Ask the administrator to review the sudoers requiretty setting.";
    }

    if ((normalized.includes("command not found") || exitCode === 127) &&
        (normalized.startsWith("sudo:") || normalized.startsWith("sh:") || !details)) {
        return `The configured privilege command "${command}" was not found on the remote host. Install it or update the Remote Root command setting.`;
    }

    if (normalized.includes("command not found") || exitCode === 127) {
        return `A required command is missing on the remote host${details ? `: ${details}` : "."} Install the required utility and try again.`;
    }

    return details || `The remote command failed with exit code ${exitCode}.`;
};

// ============================================================================
// PROGRESS INDICATION
// ============================================================================
const withProgress = async (title, operation) => {
    return vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `${title}`,
            cancellable: false
        },
        operation
    );
};

// ============================================================================
// HELPER FUNCTIONS FOR SUDO OPERATIONS
// ============================================================================
const createSudoPromise = (sudoCommand, additionalArgs, operationName, options = {}) => {
    const timeout = getTimeout();

    return new Promise((resolve, reject) => {
        const p = execFile(sudoCommand, ["-S", "-p", "[remote-root] password for %u: ", ...additionalArgs], {
            windowsHide: true,
            maxBuffer: 10 * 1024 * 1024
        });
        log(`Starting: ${operationName}`, "DEBUG");

        let timer = null;
        let stderr = "";
        let stderrBuffer = "";
        const stdoutChunks = [];
        let stdoutSize = 0;
        let passwordRequested = false;
        let settled = false;

        const stopTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            if (p.exitCode === null && !p.killed) p.kill();
            stopTimer();
            reject(err);
        };
        const startTimer = () => {
            stopTimer();
            timer = setTimeout(() => {
                if (p.exitCode === null) fail(new Error(`The remote command timed out after ${timeout / 1000} seconds.`));
            }, timeout);
        };

        startTimer();
        p.on("error", (err) => {
            if (err.code === "ENOENT") {
                fail(new Error(`The configured privilege command "${sudoCommand}" was not found on the remote host. Check the Remote Root command setting.`));
                return;
            }
            fail(new Error(`Could not start the remote privilege command: ${err.message}`));
        });
        p.stdin?.on("error", (err) => {
            if (!settled) fail(new Error(`Could not send input to the remote privilege command: ${err.message}`));
        });

        p.stdout?.on("data", (chunk) => {
            if (!options.captureStdout || settled) return;
            stdoutSize += chunk.length;
            if (stdoutSize > (options.maxStdoutBytes ?? MAX_ROOT_FILE_SIZE)) {
                fail(new Error("The file is larger than Remote Root can open."));
                return;
            }
            stdoutChunks.push(Buffer.from(chunk));
        });

        p.stderr?.on("data", (chunk) => {
            const chunkStr = chunk.toString();
            stderr += chunkStr;
            stderrBuffer += chunkStr;
            stderrBuffer = stderrBuffer.slice(-512);

            if (/password[^:\n]*:\s*$/i.test(stderrBuffer) && !passwordRequested) {
                passwordRequested = true;
                stopTimer();
                stderrBuffer = "";

                void vscode.window.showInputBox({
                    password: true,
                    title: `Sudo authentication: ${operationName}`,
                    prompt: `Enter the password for Remote - SSH user ${os.userInfo().username}. It is sent to the configured privilege command on the remote host.`,
                    placeHolder: "Remote account password",
                    ignoreFocusOut: true
                }).then((password) => {
                    if (password === undefined) {
                        fail(new vscode.CancellationError());
                        return;
                    }
                    startTimer();
                    passwordRequested = false;
                    if (p.stdin?.writable) {
                        p.stdin.write(`${password}\n`);
                        p.stdin.end();
                    } else {
                        fail(new Error("Could not send the password to sudo. Check the Remote - SSH session and privilege command configuration."));
                    }
                }, fail);
            }
        });

        p.on("exit", (code) => {
            if (settled) return;
            settled = true;
            stopTimer();
            if (code === 0) {
                log(`Success: ${operationName}`, "DEBUG");
                resolve(options.captureStdout ? Buffer.concat(stdoutChunks) : undefined);
            } else {
                const cleanError = getSudoErrorMessage(stderr, code, sudoCommand);
                log(`Failed (code ${code}): ${operationName} | ${cleanError}`, "ERROR");
                reject(new Error(cleanError));
            }
        });
    });
};

const getIdentityArgs = (uri) => uri.authority ? ["-u", uri.authority] : [];
const isSupportedFileUri = (uri) => ["file", ROOT_FILE_SCHEME].includes(uri?.scheme);
const getUriPath = (uri) => uri.scheme === "file" ? uri.fsPath : uri.path;
const createResourceUri = (filePath, sourceUri) => sourceUri?.scheme === ROOT_FILE_SCHEME
    ? vscode.Uri.from({ scheme: ROOT_FILE_SCHEME, authority: sourceUri.authority, path: filePath })
    : vscode.Uri.file(filePath);
const fireRootFileChange = (uri, type) => {
    if (uri.scheme === ROOT_FILE_SCHEME) {
        rootFileChangeEmitter?.fire([{ type, uri }]);
    }
};
const fireRootFileChanges = (filePaths, sourceUri, type, selectedUris) => {
    const rootUri = sourceUri?.scheme === ROOT_FILE_SCHEME
        ? sourceUri
        : selectedUris?.find(selectedUri => selectedUri.scheme === ROOT_FILE_SCHEME);
    if (rootUri) {
        rootFileChangeEmitter?.fire(filePaths.map(filePath => ({
            type,
            uri: createResourceUri(filePath, rootUri)
        })));
    }
};

const sudoReadDirectory = async (uri) => {
    const args = isMacOS
        ? [
            "sh",
            "-c",
            `find -H "$1" -mindepth 1 -maxdepth 1 -exec sh -c 'for entry do if [ -L "$entry" ]; then type=l; elif [ -d "$entry" ]; then type=d; else type=f; fi; printf "%s\\000%s\\000" "\${entry##*/}" "$type"; done' sh {} +`,
            "remote-root-read-directory",
            uri.path
        ]
        : ["find", "-H", uri.path, "-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\0%y\\0"];
    const output = await createSudoPromise(
        getSudoCommand(),
        [...getIdentityArgs(uri), ...args],
        "Read Folder",
        { captureStdout: true }
    );
    const entries = output.toString().split("\0");
    const result = [];
    for (let index = 0; index + 1 < entries.length; index += 2) {
        if (!entries[index]) continue;
        result.push([
            entries[index],
            entries[index + 1] === "d" ? vscode.FileType.Directory : vscode.FileType.File
        ]);
    }
    return result;
};

const sudoStatFile = async (uri) => {
    const args = isMacOS
        ? [
            "sh",
            "-c",
            'if [ -L "$1" ]; then type=l; elif [ -d "$1" ]; then type=d; else type=f; fi; printf "%s " "$type"; stat -f "%z %m %c" "$1"',
            "remote-root-stat",
            uri.path
        ]
        : ["stat", "-c", "%s %Y %Z %f", "--", uri.path];
    const output = await createSudoPromise(
        getSudoCommand(),
        [...getIdentityArgs(uri), ...args],
        "Read File Metadata",
        { captureStdout: true, maxStdoutBytes: 1024 }
    );
    const outputText = output.toString().trim();
    const match = isMacOS
        ? outputText.match(/^([dlf])\s+(\d+)\s+(\d+)\s+(\d+)$/)
        : outputText.match(/^(\d+)\s+(\d+)\s+(\d+)\s+([0-9a-fA-F]+)$/);
    if (!match) throw new Error(`Could not read file metadata for ${uri.path}.`);
    const fileMode = isMacOS ? null : Number.parseInt(match[4], 16);
    return {
        type: isMacOS
            ? (match[1] === "d" ? vscode.FileType.Directory : vscode.FileType.File)
            : ((fileMode & 0xf000) === 0x4000 ? vscode.FileType.Directory : vscode.FileType.File),
        size: Number(match[isMacOS ? 2 : 1]),
        mtime: Number(match[isMacOS ? 3 : 2]) * 1000,
        ctime: Number(match[isMacOS ? 4 : 3]) * 1000
    };
};

const createRootFileSystemProvider = () => {
    const changeEmitter = new vscode.EventEmitter();
    rootFileChangeEmitter = changeEmitter;
    const unsupportedOperation = (uri) => vscode.FileSystemError.NoPermissions(uri);

    return {
        onDidChangeFile: changeEmitter.event,
        watch: () => new vscode.Disposable(() => {}),
        stat: async (uri) => {
            const metadata = await sudoStatFile(uri);
            return {
                type: metadata.type,
                ctime: metadata.ctime,
                mtime: metadata.mtime,
                size: metadata.size
            };
        },
        readDirectory: sudoReadDirectory,
        createDirectory: async (uri) => { throw unsupportedOperation(uri); },
        readFile: (uri) => createSudoPromise(
            getSudoCommand(),
            [...getIdentityArgs(uri), "cat", uri.path],
            "Open File",
            { captureStdout: true }
        ),
        writeFile: async (uri, content, options) => {
            const metadata = await sudoStatFile(uri);
            if (!options.overwrite) {
                throw vscode.FileSystemError.FileExists(uri);
            }
            const user = uri.authority || "root";
            await sudoWriteFile(uri.path, content, user, user === "root" && metadata.type === vscode.FileType.File);
            changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
        },
        delete: async (uri) => { throw unsupportedOperation(uri); },
        rename: async (oldUri) => { throw unsupportedOperation(oldUri); },
        copy: async (source) => { throw unsupportedOperation(source); },
        dispose: () => {
            if (rootFileChangeEmitter === changeEmitter) rootFileChangeEmitter = null;
            changeEmitter.dispose();
        }
    };
};

/**
 * Atomic file write: Writes to a temp file first, then uses sudo mv.
 * This prevents stdin backpressure hangs and ensures atomic replacement.
 */
const sudoWriteFile = async (filename, content, user, preserveMetadata = false) => {
    const sudoCommand = getSudoCommand();
    const userArgs = user === "root" ? [] : ["-u", user];
    const tempFilePath = path.join(os.tmpdir(), `remote-root-${Date.now()}-${path.basename(filename)}.tmp`);
    try {
        await fs.promises.writeFile(tempFilePath, content);
        if (preserveMetadata) {
            const metadataArgs = isMacOS
                ? ["stat", "-f", "%Op %u %g", filename]
                : ["stat", "-c", "%a %u %g", "--", filename];
            const metadata = (await createSudoPromise(
                sudoCommand,
                metadataArgs,
                "Read File Permissions",
                { captureStdout: true, maxStdoutBytes: 1024 }
            )).toString().trim().split(/\s+/);
            if (metadata.length !== 3 ||
                !/^[0-7]+$/.test(metadata[0]) ||
                !/^\d+$/.test(metadata[1]) ||
                !/^\d+$/.test(metadata[2])) {
                throw new Error(`Could not preserve file permissions and ownership for ${filename}.`);
            }
            const mode = (Number.parseInt(metadata[0], 8) & 0o7777).toString(8);
            await createSudoPromise(
                sudoCommand,
                ["chown", `${metadata[1]}:${metadata[2]}`, tempFilePath],
                "Preserve File Ownership"
            );
            await createSudoPromise(
                sudoCommand,
                ["chmod", mode, tempFilePath],
                "Preserve File Permissions"
            );
        }
        await createSudoPromise(
            sudoCommand,
            [...userArgs, "mv", tempFilePath, filename],
            `Write File as ${user}`
        );
    } finally {
        try {
            await fs.promises.unlink(tempFilePath);
        } catch (err) {
            if (err.code !== "ENOENT") {
                if (preserveMetadata) {
                    try {
                        await createSudoPromise(sudoCommand, ["rm", "-f", "--", tempFilePath], "Clean Up Temporary File");
                    } catch (cleanupErr) {
                        log(`Failed to cleanup temp file ${tempFilePath}: ${getErrorMessage(cleanupErr)}`, "WARN");
                    }
                } else {
                    log(`Failed to cleanup temp file ${tempFilePath}: ${err.message}`, "WARN");
                }
            }
        }
    }
};

const sudoMove = (targetPaths, destPath, user) => createSudoPromise(getSudoCommand(), [...(user === "root" ? [] : ["-u", user]), "mv", ...targetPaths, destPath], "Move");
const sudoRename = (oldPath, newPath, user) => createSudoPromise(getSudoCommand(), [...(user === "root" ? [] : ["-u", user]), "mv", oldPath, newPath], "Rename");
const sudoDelete = (targetPaths, user) => createSudoPromise(getSudoCommand(), [...(user === "root" ? [] : ["-u", user]), "rm", "-rf", ...targetPaths], "Delete");
const sudoCreateFolder = (folderPath, user) => createSudoPromise(getSudoCommand(), [...(user === "root" ? [] : ["-u", user]), "mkdir", "-p", folderPath], "Create Folder");
const sudoExec = (args) => createSudoPromise(getSudoCommand(), args, `Exec ${args[0]}`);

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================
const getTargetPath = async (uri, allowMultiple = false) => {
    if (!uri && vscode.window.activeTextEditor) uri = vscode.window.activeTextEditor.document.uri;
    
    if (!isSupportedFileUri(uri)) {
        const files = await vscode.window.showOpenDialog({
            title: "Select files or folders for Remote Root",
            openLabel: "Select",
            canSelectFiles: true,
            canSelectFolders: true,
            canSelectMany: allowMultiple
        });
        if (!files || files.length === 0) return null;
        return allowMultiple ? files.map(f => f.fsPath) : files[0].fsPath;
    }
    return allowMultiple ? [getUriPath(uri)] : getUriPath(uri);
};

const getTargetPaths = async (uri, selectedUris, allowMultiple = true) => {
    const selections = selectedUris?.length ? selectedUris : (isSupportedFileUri(uri) ? [uri] : []);
    const paths = selections.filter(isSupportedFileUri).map(getUriPath);
    if (paths.length > 0) return allowMultiple ? paths : paths[0];
    return getTargetPath(uri, allowMultiple);
};

const validateChmodMode = (mode) => /^[0-7]{3,4}$/.test(mode) || /^[ugo]*[+\-=][rwxXst]+([,][ugo]*[+\-=][rwxXst]+)*$/.test(mode);
const validateOwnerFormat = (owner) => /^[a-zA-Z0-9._-]+$|^[a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+$|^\d+$|^\d+:\d+$/.test(owner);

const validateArchiveFormat = (archivePath) => {
    const lower = archivePath.toLowerCase();
    return [
        ".zip", ".7z", ".rar", ".tar", 
        ".gz", ".tgz", ".tar.gz", 
        ".bz2", ".tbz2", ".tar.bz2", 
        ".xz", ".txz", ".tar.xz",
        ".zst", ".tzst", ".tar.zst",
        ".lzma", ".tar.lzma"
    ].some(ext => lower.endsWith(ext));
};

const pathExists = async (filePath, useSudo = false) => {
    if (useSudo) {
        try {
            await sudoStatFile(vscode.Uri.from({ scheme: ROOT_FILE_SCHEME, path: filePath }));
            return true;
        } catch (err) {
            if (/No such file or directory/i.test(getErrorMessage(err))) return false;
            throw err;
        }
    }

    try {
        await fs.promises.lstat(filePath);
        return true;
    } catch (err) {
        if (err.code === "ENOENT") return false;
        throw err;
    }
};

const isDirectoryPath = async (filePath, useSudo = false) => {
    if (useSudo) {
        const metadata = await sudoStatFile(vscode.Uri.from({ scheme: ROOT_FILE_SCHEME, path: filePath }));
        return metadata.type === vscode.FileType.Directory;
    }
    return (await fs.promises.stat(filePath)).isDirectory();
};

const isPrivilegedWorkspaceTarget = (uri, selectedUris) =>
    uri?.scheme === ROOT_FILE_SCHEME || selectedUris?.some(selectedUri => selectedUri.scheme === ROOT_FILE_SCHEME);

const handleNewFile = async (uri, user) => {
    try {
        const targetUri = uri || vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(os.homedir());
        if (!isSupportedFileUri(targetUri)) return;

        const pathValue = getUriPath(targetUri) + path.sep;
        const filepath = await vscode.window.showInputBox({
            value: pathValue,
            valueSelection: [pathValue.length, pathValue.length],
            prompt: "Enter the full path for the new file.",
            placeHolder: "/etc/example.conf"
        });
        
        if (!filepath || filepath.endsWith(path.sep)) return;

        const emptyContent = await vscode.workspace.encode("");
        await withProgress(`Creating file as ${user}...`, async () => {
            await sudoWriteFile(filepath, emptyContent, user);
        });
        const fileUri = createResourceUri(filepath, targetUri);
        fireRootFileChange(fileUri, vscode.FileChangeType.Created);
        await vscode.commands.executeCommand("vscode.open", fileUri);
        showOperationSuccess(`File created successfully as ${user}.`);
    } catch (err) {
        showOperationError("Create file", err);
    }
};

const handleNewFolder = async (uri, user) => {
    try {
        const targetUri = uri || vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(os.homedir());
        if (!isSupportedFileUri(targetUri)) return;

        const pathValue = getUriPath(targetUri) + path.sep;
        const folderpath = await vscode.window.showInputBox({
            value: pathValue,
            valueSelection: [pathValue.length, pathValue.length],
            prompt: "Enter the full path for the new folder.",
            placeHolder: "/etc/example"
        });

        if (!folderpath) return;

        await withProgress(`Creating folder as ${user}...`, async () => {
            await sudoCreateFolder(folderpath, user);
        });
        fireRootFileChange(createResourceUri(folderpath, targetUri), vscode.FileChangeType.Created);
        showOperationSuccess(`Folder created successfully as ${user}.`);
    } catch (err) {
        showOperationError("Create folder", err);
    }
};

// ============================================================================
// EXTENSION ACTIVATION
// ============================================================================
exports.activate = async (context) => {
    await vscode.commands.executeCommand("setContext", "remote-root.clipboardHasItems", false);
    log("Extension activated", "INFO");
    let lastUser = "";
    let fileClipboard = null;
    const rootFileSystemProvider = createRootFileSystemProvider();
    context.subscriptions.push(
        rootFileSystemProvider,
        vscode.workspace.registerFileSystemProvider(ROOT_FILE_SCHEME, rootFileSystemProvider, { isCaseSensitive: true })
    );

    const promptForUser = async () => {
        const user = await vscode.window.showInputBox({
            value: lastUser,
            placeHolder: "username",
            prompt: "Enter the remote username to use for this operation.",
            validateInput: (value) => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(value)
                ? undefined
                : "Enter a valid remote username."
        });
        if (user === undefined) return undefined;
        lastUser = user;
        return user;
    };

    const getResourceToOpen = async (uri) => {
        if (uri?.scheme === "file" || uri?.scheme === ROOT_FILE_SCHEME) return uri;
        const files = await vscode.window.showOpenDialog({
            title: "Select a file or folder to open with Remote Root",
            openLabel: "Open",
            canSelectFiles: true,
            canSelectFolders: true,
            canSelectMany: false
        });
        return files?.[0];
    };

    const getSelectedFileUris = (uri, selectedUris) => {
        const resources = selectedUris?.length ? selectedUris : (uri ? [uri] : []);
        const seenPaths = new Set();
        return resources.filter(isSupportedFileUri).filter(resource => {
            const key = `${resource.authority || ""}:${getUriPath(resource)}`;
            if (seenPaths.has(key)) return false;
            seenPaths.add(key);
            return true;
        });
    };

    const setClipboardState = async () => {
        await vscode.commands.executeCommand("setContext", "remote-root.clipboardHasItems", Boolean(fileClipboard?.items.length));
    };

    context.subscriptions.push(vscode.commands.registerCommand("remote-root.cut", async (uri, selectedUris) => {
        const items = getSelectedFileUris(uri, selectedUris);
        if (items.length === 0) {
            vscode.window.showInformationMessage("Select one or more files or folders to cut.");
            return;
        }
        fileClipboard = { operation: "cut", items };
        await setClipboardState();
        vscode.window.showInformationMessage(`Cut ${countItems(items.length)}. Choose a destination folder and select Paste as Root.`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand("remote-root.copy", async (uri, selectedUris) => {
        const items = getSelectedFileUris(uri, selectedUris);
        if (items.length === 0) {
            vscode.window.showInformationMessage("Select one or more files or folders to copy.");
            return;
        }
        fileClipboard = { operation: "copy", items };
        await setClipboardState();
        vscode.window.showInformationMessage(`Copied ${countItems(items.length)}. Choose a destination folder and select Paste as Root.`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand("remote-root.paste", async (uri) => {
        let operation = "Paste";
        try {
            if (!fileClipboard?.items.length) {
                vscode.window.showInformationMessage("The Remote Root clipboard is empty.");
                return;
            }
            const clipboard = fileClipboard;
            const clipboardItems = clipboard.items.slice();
            const destinationUri = isSupportedFileUri(uri)
                ? uri
                : vscode.workspace.workspaceFolders?.[0]?.uri;
            if (!isSupportedFileUri(destinationUri)) {
                throw new Error("Open a workspace or select a destination folder before pasting.");
            }
            const destinationPath = getUriPath(destinationUri);
            const destinationMetadata = await sudoStatFile(vscode.Uri.from({
                scheme: ROOT_FILE_SCHEME,
                path: destinationPath
            }));
            if (destinationMetadata.type !== vscode.FileType.Directory) {
                throw new Error("Choose a folder as the paste destination.");
            }

            const sourcePaths = clipboardItems.map(getUriPath);
            const sourceMetadata = await Promise.all(clipboardItems.map(item => sudoStatFile(vscode.Uri.from({
                scheme: ROOT_FILE_SCHEME,
                path: getUriPath(item)
            }))));
            const destinations = sourcePaths.map(sourcePath => path.join(destinationPath, path.basename(sourcePath)));
            if (new Set(destinations.map(targetPath => path.resolve(targetPath))).size !== destinations.length) {
                throw new Error("The selected items contain duplicate names and cannot all be pasted into this folder.");
            }
            const sourcePathSet = new Set(sourcePaths.map(sourcePath => path.resolve(sourcePath)));
            for (let index = 0; index < sourcePaths.length; index++) {
                const sourcePath = path.resolve(sourcePaths[index]);
                const targetPath = path.resolve(destinations[index]);
                if (sourceMetadata[index].type === vscode.FileType.Directory &&
                    targetPath !== sourcePath &&
                    !path.relative(sourcePath, targetPath).startsWith(`..${path.sep}`) &&
                    path.relative(sourcePath, targetPath) !== "..") {
                    throw new Error("A folder cannot be pasted into itself or one of its subfolders.");
                }
            }

            const getAlternatePath = async (targetPath) => {
                const basename = path.basename(targetPath);
                const extensionIndex = basename.lastIndexOf(".");
                const hasExtension = extensionIndex > 0;
                const name = hasExtension ? basename.slice(0, extensionIndex) : basename;
                const extension = hasExtension ? basename.slice(extensionIndex) : "";
                for (let copyIndex = 1; ; copyIndex++) {
                    const copySuffix = copyIndex === 1 ? "copy" : `copy ${copyIndex}`;
                    const alternatePath = path.join(
                        path.dirname(targetPath),
                        `${name} (${copySuffix})${extension}`
                    );
                    if (!(await pathExists(alternatePath, true))) return alternatePath;
                }
            };

            const pastePlan = [];
            for (let index = 0; index < sourcePaths.length; index++) {
                const sourcePath = sourcePaths[index];
                let targetPath = destinations[index];
                const isSamePath = path.resolve(sourcePath) === path.resolve(targetPath);
                if (isSamePath && clipboard.operation === "cut") continue;

                const destinationExists = await pathExists(targetPath, true);
                if (destinationExists && sourcePathSet.has(path.resolve(targetPath)) && !isSamePath) {
                    throw new Error("A destination conflicts with another selected item. Choose a different destination folder.");
                }

                let replace = false;
                if (isSamePath || destinationExists) {
                    const keepBothAction = clipboard.operation === "copy" ? "Keep Both" : "Use New Name";
                    const choices = isSamePath
                        ? [keepBothAction, "Skip"]
                        : ["Replace", keepBothAction, "Skip"];
                    const choice = await vscode.window.showWarningMessage(
                        isSamePath
                            ? `"${path.basename(sourcePath)}" is already in this folder.`
                            : `"${path.basename(targetPath)}" already exists in the destination.`,
                        { modal: true },
                        ...choices
                    );
                    if (choice === "Skip") continue;
                    if (choice !== "Replace" && choice !== keepBothAction) return;
                    if (choice === keepBothAction) {
                        targetPath = await getAlternatePath(targetPath);
                    } else {
                        replace = true;
                    }
                }

                pastePlan.push({
                    sourcePath,
                    targetPath,
                    item: clipboardItems[index],
                    replace
                });
            }

            if (pastePlan.length === 0) {
                vscode.window.showInformationMessage(
                    clipboard.operation === "cut"
                        ? "Nothing to move; the selected item is already in this folder."
                        : "Nothing was pasted."
                );
                return;
            }

            operation = `${clipboard.operation === "cut" ? "Move" : "Copy"} ${countItems(pastePlan.length)}`;
            await withProgress(`${operation}...`, async () => {
                for (const item of pastePlan) {
                    if (item.replace) await sudoDelete([item.targetPath], "root");
                    if (clipboard.operation === "copy") {
                        await sudoExec(["cp", "-a", "--", item.sourcePath, item.targetPath]);
                    } else {
                        await sudoExec(["mv", "-f", "--", item.sourcePath, item.targetPath]);
                        fireRootFileChanges([item.sourcePath], item.item, vscode.FileChangeType.Deleted);
                        clipboard.items = clipboard.items.filter(clipboardItem => clipboardItem !== item.item);
                        if (fileClipboard === clipboard && clipboard.items.length === 0) fileClipboard = null;
                        await setClipboardState();
                    }
                    fireRootFileChanges([item.targetPath], destinationUri, vscode.FileChangeType.Created);
                }
            });
            if (clipboard.operation === "cut" && fileClipboard === clipboard) {
                if (clipboard.items.length === 0) fileClipboard = null;
                await setClipboardState();
            }
            showOperationSuccess(`${operation} successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand("remote-root.openAsUser", async (uri) => {
        try {
            const user = await promptForUser();
            if (!user) return;
            const resource = await getResourceToOpen(uri);
            if (!resource) return;
            const userUri = vscode.Uri.from({ scheme: ROOT_FILE_SCHEME, authority: user, path: resource.path });
            await withProgress(`Opening as ${user}...`, async () => {
                const metadata = await sudoStatFile(userUri);
                await vscode.commands.executeCommand(
                    metadata.type === vscode.FileType.Directory ? "vscode.openFolder" : "vscode.open",
                    userUri,
                    ...(metadata.type === vscode.FileType.Directory ? [{ forceNewWindow: true }] : [])
                );
            });
            showOperationSuccess(`Opened ${path.basename(resource.path)} as ${user}.`);
        } catch (err) {
            showOperationError("Open as user", err);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand("remote-root.open", async (uri) => {
        try {
            const resource = await getResourceToOpen(uri);
            if (!resource) return;
            const rootUri = vscode.Uri.from({ scheme: ROOT_FILE_SCHEME, path: resource.path });
            await withProgress("Opening as root...", async () => {
                const metadata = await sudoStatFile(rootUri);
                await vscode.commands.executeCommand(
                    metadata.type === vscode.FileType.Directory ? "vscode.openFolder" : "vscode.open",
                    rootUri,
                    ...(metadata.type === vscode.FileType.Directory ? [{ forceNewWindow: true }] : [])
                );
            });
            showOperationSuccess(`Opened ${path.basename(resource.path)} as root.`);
        } catch (err) {
            showOperationError("Open as root", err);
        }
    }));

    // Sudo access check
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.sudo", async () => {
        try {
            await withProgress("Checking sudo access...", async () => {
                await createSudoPromise(getSudoCommand(), ["-v"], "Check sudo access");
            });
            showOperationSuccess("Sudo access is available for this Remote - SSH account.");
        } catch (err) {
            showOperationError("Sudo access", err);
        }
    }));

    // Save as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.saveFile", async (arg) => {
        const user = typeof arg === "string" ? arg : "root";
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showInformationMessage("Open a file in the editor before using Save as Root.");
            return;
        }

        const editorScheme = editor.document.uri.scheme;
        if (![ROOT_FILE_SCHEME, "file", "untitled"].includes(editorScheme)) {
            return vscode.commands.executeCommand("workbench.action.files.save");
        }

        try {
            const fileContent = await vscode.workspace.encode(editor.document.getText(), { encoding: editor.document.encoding });
            let saveUri;
            if (editor.document.isUntitled) {
                saveUri = await vscode.window.showSaveDialog({
                    title: `Save file as ${user}`,
                    saveLabel: "Save",
                    filters: { "All Files": ["*"] }
                });
                if (!saveUri) return;
            }

            await withProgress(`Saving as ${user}...`, async () => {
                if (editorScheme === ROOT_FILE_SCHEME) {
                    await sudoWriteFile(editor.document.uri.path, fileContent, user, user === "root");
                    await vscode.commands.executeCommand("workbench.action.files.revert");
                } else if (!editor.document.isUntitled) {
                    await sudoWriteFile(editor.document.fileName, fileContent, user, user === "root");
                    await vscode.commands.executeCommand("workbench.action.files.revert");
                } else {
                    await sudoWriteFile(saveUri.fsPath, fileContent, user);
                    const newDoc = await vscode.workspace.openTextDocument(saveUri.fsPath);
                    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
                    await vscode.window.showTextDocument(newDoc, editor.viewColumn);
                }
            });
            showOperationSuccess(`Saved successfully as ${user}.`);
        } catch (err) {
            showOperationError("Save", err);
        }
    }));

    // Save as User
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.saveFileAsUser", async () => {
        const user = await promptForUser();
        if (user) {
            await vscode.commands.executeCommand("remote-root.saveFile", user);
        }
    }));

    // New Items as Root / User
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFile", uri => handleNewFile(uri, "root")));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFileAsUser", async uri => {
        const user = await promptForUser();
        if (user) await handleNewFile(uri, user);
    }));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFolder", uri => handleNewFolder(uri, "root")));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFolderAsUser", async uri => {
        const user = await promptForUser();
        if (user) await handleNewFolder(uri, user);
    }));

    // Move as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.move", async (uri, selectedUris) => {
        let operation = "Move";
        try {
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Move ${countItems(targetPaths.length)}`;

            const defaultDest = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(targetPaths[0]))?.uri.fsPath || path.dirname(targetPaths[0]);
            const destPath = await vscode.window.showInputBox({
                prompt: `Move ${countItems(targetPaths.length)} to`,
                value: defaultDest + path.sep,
                placeHolder: "/path/to/destination"
            });
            
            if (!destPath?.trim()) return;
            if (await vscode.window.showWarningMessage(`Move ${countItems(targetPaths.length)} to ${destPath}?`, { modal: true }, "Yes") !== "Yes") return;

            await withProgress(`Moving ${countItems(targetPaths.length)}...`, async () => {
                await sudoExec(["mkdir", "-p", destPath]);
                await sudoMove(targetPaths, destPath, "root");
            });
            fireRootFileChanges(targetPaths, uri, vscode.FileChangeType.Deleted, selectedUris);
            fireRootFileChanges(
                targetPaths.map(targetPath => path.join(destPath, path.basename(targetPath))),
                uri,
                vscode.FileChangeType.Created,
                selectedUris
            );

            showOperationSuccess(`${countItems(targetPaths.length)} moved successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Rename as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.rename", async (uri, selectedUris) => {
        let operation = "Rename";
        let renamedCount = 0;
        let plannedCount = 0;
        try {
            const targetPaths = [...new Set(await getTargetPaths(uri, selectedUris))];
            if (targetPaths.length === 0) return;
            const useSudoForChecks = isPrivilegedWorkspaceTarget(uri, selectedUris);

            for (const targetPath of targetPaths) {
                if (!(await pathExists(targetPath, useSudoForChecks))) {
                    throw new Error(`The selected path does not exist: ${targetPath}`);
                }
            }

            const renamePlan = [];
            for (const [index, targetPath] of targetPaths.entries()) {
                const baseName = path.basename(targetPath);
                const extensionIndex = baseName.lastIndexOf(".");
                const newName = await vscode.window.showInputBox({
                    prompt: targetPaths.length > 1
                        ? `Rename item ${index + 1} of ${targetPaths.length}`
                        : "Rename as root",
                    value: baseName,
                    placeHolder: "new-name",
                    valueSelection: [0, extensionIndex > 0 ? extensionIndex : baseName.length],
                    validateInput: (value) => {
                        if (!value) return "Enter a name.";
                        if (value === "." || value === ".." || path.basename(value) !== value || path.isAbsolute(value)) {
                            return "Enter a name only, not a path.";
                        }
                        return undefined;
                    }
                });
                if (newName === undefined) return;
                if (newName !== baseName) {
                    renamePlan.push({
                        oldPath: targetPath,
                        newPath: path.join(path.dirname(targetPath), newName)
                    });
                }
            }

            if (renamePlan.length === 0) return;
            plannedCount = renamePlan.length;
            operation = `Rename ${countItems(plannedCount)}`;

            const destinations = new Set();
            for (const change of renamePlan) {
                const normalizedDestination = path.normalize(change.newPath);
                if (destinations.has(normalizedDestination)) {
                    throw new Error(`More than one item would be renamed to "${change.newPath}". Choose unique names.`);
                }
                destinations.add(normalizedDestination);

                if (await pathExists(change.newPath, useSudoForChecks)) {
                    throw new Error(`An item already exists at the destination: ${change.newPath}`);
                }
            }

            if (targetPaths.length > 1) {
                const detail = renamePlan
                    .map(({ oldPath, newPath }) => `${oldPath} → ${path.basename(newPath)}`)
                    .join("\n");
                const confirmation = await vscode.window.showWarningMessage(
                    `Rename ${countItems(renamePlan.length)} as shown below?`,
                    { modal: true, detail },
                    "Rename"
                );
                if (confirmation !== "Rename") return;
            }

            await withProgress(`Renaming ${countItems(renamePlan.length)}...`, async () => {
                for (const { oldPath, newPath } of renamePlan) {
                    await sudoRename(oldPath, newPath, "root");
                    fireRootFileChanges([oldPath], uri, vscode.FileChangeType.Deleted, selectedUris);
                    fireRootFileChanges([newPath], uri, vscode.FileChangeType.Created, selectedUris);
                    renamedCount++;
                }
            });

            showOperationSuccess(`${countItems(renamedCount)} renamed successfully.`);
        } catch (err) {
            if (isCancellation(err)) {
                if (renamedCount > 0) {
                    const verb = renamedCount === 1 ? "was" : "were";
                    const message = `${operation} was cancelled. ${countItems(renamedCount)} ${verb} already renamed.`;
                    log(message, "WARN");
                    vscode.window.showWarningMessage(message);
                }
                return;
            }

            const partialResult = renamedCount > 0 && renamedCount < plannedCount
                ? ` ${countItems(renamedCount)} ${renamedCount === 1 ? "was" : "were"} renamed before the failure.`
                : "";
            showOperationError(operation, new Error(`${getErrorMessage(err)}${partialResult}`));
        }
    }));

    // Delete as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.delete", async (uri, selectedUris) => {
        let operation = "Delete";
        try {
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Delete ${countItems(targetPaths.length)}`;

            if (await vscode.window.showWarningMessage(`Permanently delete ${countItems(targetPaths.length)}?`, { modal: true }, "Delete") !== "Delete") return;

            await withProgress(`Deleting ${countItems(targetPaths.length)}...`, async () => {
                await sudoDelete(targetPaths, "root");
            });
            fireRootFileChanges(targetPaths, uri, vscode.FileChangeType.Deleted, selectedUris);
            showOperationSuccess(`${countItems(targetPaths.length)} deleted successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Chmod
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.chmod", async (uri, selectedUris) => {
        let operation = "Change permissions";
        try {
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Change permissions for ${countItems(targetPaths.length)}`;
            const useSudoForChecks = isPrivilegedWorkspaceTarget(uri, selectedUris);

            const mode = await vscode.window.showInputBox({
                prompt: "Enter octal or symbolic permissions.",
                placeHolder: "0755 or u+x"
            });
            if (!mode) return;
            if (!validateChmodMode(mode)) throw new Error("Invalid format. Use octal (e.g., 0755) or symbolic (e.g., u+x).");

            let scope = "Selected item(s) only";
            let isDirectory = false;
            for (const p of targetPaths) {
                if (await pathExists(p, useSudoForChecks) && await isDirectoryPath(p, useSudoForChecks)) {
                    isDirectory = true;
                    break;
                }
            }

            if (isDirectory) {
                const choice = await vscode.window.showQuickPick(
                    [
                        "Selected item(s) only",
                        "All files and folders (recursive)",
                        "Folders only (including all folders)",
                        "Files only (including all files)"
                    ],
                    { placeHolder: "Select scope for permissions" }
                );
                if (!choice) return;
                scope = choice;
            }

            await withProgress(`Updating permissions for ${countItems(targetPaths.length)}...`, async () => {
                if (scope === "Folders only (including all folders)") {
                    for (const p of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type d -exec chmod "$0" {} +', mode, p]);
                    }
                } else if (scope === "Files only (including all files)") {
                    for (const p of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type f -exec chmod "$0" {} +', mode, p]);
                    }
                } else {
                    const args = ["chmod"];
                    if (scope === "All files and folders (recursive)") args.push("-R");
                    await sudoExec([...args, mode, ...targetPaths]);
                }
            });

            fireRootFileChanges(targetPaths, uri, vscode.FileChangeType.Changed, selectedUris);
            showOperationSuccess(`Permissions updated for ${countItems(targetPaths.length)}.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Chown
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.chown", async (uri, selectedUris) => {
        let operation = "Change ownership";
        try {
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Change ownership for ${countItems(targetPaths.length)}`;
            const useSudoForChecks = isPrivilegedWorkspaceTarget(uri, selectedUris);

            const owner = await vscode.window.showInputBox({
                prompt: "Enter the owner and optionally the group.",
                placeHolder: "www-data:www-data or 1000:1000"
            });
            if (!owner) return;
            if (!validateOwnerFormat(owner)) throw new Error("Invalid format. Use user:group or uid:gid.");

            let scope = "Selected item(s) only";
            let isDirectory = false;
            for (const p of targetPaths) {
                if (await pathExists(p, useSudoForChecks) && await isDirectoryPath(p, useSudoForChecks)) {
                    isDirectory = true;
                    break;
                }
            }

            if (isDirectory) {
                const choice = await vscode.window.showQuickPick(
                    [
                        "Selected item(s) only",
                        "All files and folders (recursive)",
                        "Folders only (including all folders)",
                        "Files only (including all files)"
                    ],
                    { placeHolder: "Select scope for ownership" }
                );
                if (!choice) return;
                scope = choice;
            }

            await withProgress(`Updating ownership for ${countItems(targetPaths.length)}...`, async () => {
                if (scope === "Folders only (including all folders)") {
                    for (const p of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type d -exec chown "$0" {} +', owner, p]);
                    }
                } else if (scope === "Files only (including all files)") {
                    for (const p of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type f -exec chown "$0" {} +', owner, p]);
                    }
                } else {
                    const args = ["chown"];
                    if (scope === "All files and folders (recursive)") args.push("-R");
                    await sudoExec([...args, owner, ...targetPaths]);
                }
            });

            fireRootFileChanges(targetPaths, uri, vscode.FileChangeType.Changed, selectedUris);
            showOperationSuccess(`Ownership updated for ${countItems(targetPaths.length)}.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Change file attributes (Linux chattr)
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.chattr", async (uri, selectedUris) => {
        let operation = "Change attributes";
        try {
            if (!supportsChattr) {
                vscode.window.showInformationMessage("Change Attributes is available only on Linux systems with chattr installed.");
                return;
            }
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths?.length) return;

            const attributes = await vscode.window.showInputBox({
                prompt: "Add or remove Linux file attributes (for example, +i or -a)",
                placeHolder: "+i",
                validateInput: value => /^[+-][A-Za-z]+$/.test(value)
                    ? undefined
                    : "Enter + or - followed by one or more chattr flags (for example, +i or -a)."
            });
            if (attributes === undefined) return;

            const useSudoForChecks = isPrivilegedWorkspaceTarget(uri, selectedUris);
            let scope = "Selected item(s) only";
            let isDirectory = false;
            for (const targetPath of targetPaths) {
                if (await pathExists(targetPath, useSudoForChecks) && await isDirectoryPath(targetPath, useSudoForChecks)) {
                    isDirectory = true;
                    break;
                }
            }

            if (isDirectory) {
                const choice = await vscode.window.showQuickPick(
                    [
                        "Selected item(s) only",
                        "All files and folders (recursive)",
                        "Folders only (including all folders)",
                        "Files only (including all files)"
                    ],
                    { placeHolder: "Select scope for attributes" }
                );
                if (!choice) return;
                scope = choice;
            }

            await withProgress(`Updating attributes for ${countItems(targetPaths.length)}...`, async () => {
                if (scope === "Folders only (including all folders)") {
                    for (const targetPath of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type d -exec chattr "$0" -- {} +', attributes, targetPath]);
                    }
                } else if (scope === "Files only (including all files)") {
                    for (const targetPath of targetPaths) {
                        await sudoExec(["sh", "-c", 'find "$1" -type f -exec chattr "$0" -- {} +', attributes, targetPath]);
                    }
                } else {
                    const args = ["chattr"];
                    if (scope === "All files and folders (recursive)") args.push("-R");
                    await sudoExec([...args, attributes, "--", ...targetPaths]);
                }
            });
            fireRootFileChanges(targetPaths, uri, vscode.FileChangeType.Changed, selectedUris);
            showOperationSuccess(`Attributes updated for ${countItems(targetPaths.length)}.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Compress
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.compress", async (uri, selectedUris) => {
        let operation = "Compress";
        try {
            const targetPaths = await getTargetPaths(uri, selectedUris);
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Compress ${countItems(targetPaths.length)}`;

            const defaultArchive = path.join(path.dirname(targetPaths[0]), (targetPaths.length === 1 ? path.basename(targetPaths[0]) : "archive") + ".tar.gz");
            const archivePath = await vscode.window.showInputBox({
                prompt: `Choose an archive destination for ${countItems(targetPaths.length)}.`,
                value: defaultArchive,
                placeHolder: "/path/to/archive.tar.gz"
            });
            
            if (!archivePath) return;
            if (!validateArchiveFormat(archivePath)) throw new Error("Invalid format. Use .zip, .7z, .rar, .tar, .gz, .bz2, .xz, .zst, etc.");

            await withProgress(`Compressing ${countItems(targetPaths.length)}...`, async () => {
                const parentDir = path.dirname(targetPaths[0]);
                const baseNames = targetPaths.map(p => path.basename(p));
                const lowerPath = archivePath.toLowerCase();

                let args = [];
                if (lowerPath.endsWith(".zip")) {
                    args = ["sh", "-c", 'cd "$1" && shift && zip -r "$0" "$@"', archivePath, parentDir, ...baseNames];
                } else if (lowerPath.endsWith(".7z")) {
                    args = ["sh", "-c", 'cd "$1" && shift && 7z a "$0" "$@"', archivePath, parentDir, ...baseNames];
                } else if (lowerPath.endsWith(".rar")) {
                    args = ["sh", "-c", 'cd "$1" && shift && rar a "$0" "$@"', archivePath, parentDir, ...baseNames];
                } else if (lowerPath.endsWith(".tar")) {
                    args = ["tar", "-C", parentDir, "-cf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
                    args = ["tar", "-C", parentDir, "-czf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.bz2") || lowerPath.endsWith(".tbz2")) {
                    args = ["tar", "-C", parentDir, "-cjf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.xz") || lowerPath.endsWith(".txz")) {
                    args = ["tar", "-C", parentDir, "-cJf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.zst") || lowerPath.endsWith(".tzst")) {
                    args = isMacOS
                        ? ["bash", "-o", "pipefail", "-c", 'archive=$0; directory=$1; shift 2; cd "$directory" && tar -cf - "$@" | zstd -c > "$archive"', archivePath, parentDir, ...baseNames]
                        : ["tar", "-C", parentDir, "--zstd", "-cf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.lzma")) {
                    args = isMacOS
                        ? ["bash", "-o", "pipefail", "-c", 'archive=$0; directory=$1; shift 2; cd "$directory" && tar -cf - "$@" | lzma -c > "$archive"', archivePath, parentDir, ...baseNames]
                        : ["tar", "-C", parentDir, "--lzma", "-cf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".gz")) {
                    if (targetPaths.length > 1) throw new Error("GZIP (.gz) only supports compressing a single file. Use .tar.gz for multiple files.");
                    args = ["sh", "-c", 'gzip -c "$1" > "$0"', archivePath, ...targetPaths];
                } else if (lowerPath.endsWith(".bz2")) {
                    if (targetPaths.length > 1) throw new Error("BZIP2 (.bz2) only supports compressing a single file. Use .tar.bz2 for multiple files.");
                    args = ["sh", "-c", 'bzip2 -c "$1" > "$0"', archivePath, ...targetPaths];
                } else if (lowerPath.endsWith(".xz")) {
                    if (targetPaths.length > 1) throw new Error("XZ (.xz) only supports compressing a single file. Use .tar.xz for multiple files.");
                    args = ["sh", "-c", 'xz -c "$1" > "$0"', archivePath, ...targetPaths];
                } else if (lowerPath.endsWith(".zst")) {
                    if (targetPaths.length > 1) throw new Error("ZSTD (.zst) only supports compressing a single file. Use .tar.zst for multiple files.");
                    args = ["sh", "-c", 'zstd -c "$1" > "$0"', archivePath, ...targetPaths];
                } else if (lowerPath.endsWith(".lzma")) {
                    if (targetPaths.length > 1) throw new Error("LZMA (.lzma) only supports compressing a single file. Use .tar.lzma for multiple files.");
                    args = ["sh", "-c", 'lzma -c "$1" > "$0"', archivePath, ...targetPaths];
                } else {
                    throw new Error("Unsupported archive format.");
                }

                await sudoExec(args);
            });

            fireRootFileChanges([archivePath], uri, vscode.FileChangeType.Created, selectedUris);
            showOperationSuccess(`Compressed ${countItems(targetPaths.length)} into an archive successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Extract
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.extract", async (uri) => {
        try {
            const targetPath = isSupportedFileUri(uri) ? getUriPath(uri) : await getTargetPath(uri);
            const useSudoForChecks = uri?.scheme === ROOT_FILE_SCHEME;
            if (!targetPath || !(await pathExists(targetPath, useSudoForChecks))) return;

            const destPath = await vscode.window.showInputBox({
                prompt: `Choose where to extract ${path.basename(targetPath)}.`,
                value: path.dirname(targetPath),
                placeHolder: "/path/to/destination"
            });
            if (!destPath) return;

            await withProgress("Extracting...", async () => {
                await sudoExec(["mkdir", "-p", destPath]);
                
                const lowerPath = targetPath.toLowerCase();
                let args = [];

                if (lowerPath.endsWith(".zip")) {
                    args = ["sh", "-c", 'unzip -o "$0" -d "$1"', targetPath, destPath];
                } else if (lowerPath.endsWith(".7z")) {
                    args = ["sh", "-c", '7z x "$0" -o"$1" -y', targetPath, destPath];
                } else if (lowerPath.endsWith(".rar")) {
                    args = ["sh", "-c", 'unrar x -o+ "$0" "$1/"', targetPath, destPath];
                } else if (lowerPath.endsWith(".tar")) {
                    args = ["tar", "-xf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
                    args = ["tar", "-xzf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.bz2") || lowerPath.endsWith(".tbz2")) {
                    args = ["tar", "-xjf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.xz") || lowerPath.endsWith(".txz")) {
                    args = ["tar", "-xJf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.zst") || lowerPath.endsWith(".tzst")) {
                    args = isMacOS
                        ? ["bash", "-o", "pipefail", "-c", 'zstd -dc "$0" | tar -xf - -C "$1"', targetPath, destPath]
                        : ["tar", "--zstd", "-xf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.lzma")) {
                    args = isMacOS
                        ? ["bash", "-o", "pipefail", "-c", 'lzma -dc "$0" | tar -xf - -C "$1"', targetPath, destPath]
                        : ["tar", "--lzma", "-xf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".gz")) {
                    args = ["sh", "-c", 'gzip -dc "$0" > "$1"', targetPath, path.join(destPath, path.basename(targetPath, ".gz"))];
                } else if (lowerPath.endsWith(".bz2")) {
                    args = ["sh", "-c", 'bzip2 -dc "$0" > "$1"', targetPath, path.join(destPath, path.basename(targetPath, ".bz2"))];
                } else if (lowerPath.endsWith(".xz")) {
                    args = ["sh", "-c", 'xz -dc "$0" > "$1"', targetPath, path.join(destPath, path.basename(targetPath, ".xz"))];
                } else if (lowerPath.endsWith(".zst")) {
                    args = ["sh", "-c", 'zstd -dc "$0" > "$1"', targetPath, path.join(destPath, path.basename(targetPath, ".zst"))];
                } else if (lowerPath.endsWith(".lzma")) {
                    args = ["sh", "-c", 'lzma -dc "$0" > "$1"', targetPath, path.join(destPath, path.basename(targetPath, ".lzma"))];
                } else {
                    args = ["tar", "-xf", targetPath, "-C", destPath];
                }

                await sudoExec(args);
            });

            fireRootFileChanges([destPath], uri, vscode.FileChangeType.Changed);
            showOperationSuccess("Archive extracted successfully.");
        } catch (err) {
            showOperationError("Extract", err);
        }
    }));
};

exports.deactivate = () => {
    log("Extension deactivated", "INFO");
    if (outputChannel) outputChannel.dispose();
    outputChannel = null;
};