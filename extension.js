const vscode = require("vscode");
const { execFile } = require("child_process");
const os = require("os");
const path = require("path");
const fs = require("fs");

// ============================================================================
// CONFIGURATION AND CONSTANTS
// ============================================================================
let outputChannel = null;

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
const createSudoPromise = (sudoCommand, additionalArgs, operationName) => {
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
                resolve();
            } else {
                const cleanError = getSudoErrorMessage(stderr, code, sudoCommand);
                log(`Failed (code ${code}): ${operationName} | ${cleanError}`, "ERROR");
                reject(new Error(cleanError));
            }
        });
    });
};

/**
 * Atomic file write: Writes to a temp file first, then uses sudo mv.
 * This prevents stdin backpressure hangs and ensures atomic replacement.
 */
const sudoWriteFile = async (filename, content, user) => {
    const sudoCommand = getSudoCommand();
    const userArgs = user === "root" ? [] : ["-u", user];
    const tempFilePath = path.join(os.tmpdir(), `remote-root-${Date.now()}-${path.basename(filename)}.tmp`);
    try {
        await fs.promises.writeFile(tempFilePath, content);
        await createSudoPromise(
            sudoCommand,
            [...userArgs, "mv", tempFilePath, filename],
            `Write File as ${user}`
        );
    } finally {
        try {
            await fs.promises.unlink(tempFilePath);
        } catch (err) {
            log(`Failed to cleanup temp file ${tempFilePath}: ${err.message}`, "WARN");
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
    
    if (!uri || uri.scheme !== "file") {
        const files = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: allowMultiple });
        if (!files || files.length === 0) return null;
        return allowMultiple ? files.map(f => f.fsPath) : files[0].fsPath;
    }
    return allowMultiple ? [uri.fsPath] : uri.fsPath;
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

const pathExists = async (filePath) => {
    try {
        await fs.promises.lstat(filePath);
        return true;
    } catch (err) {
        if (err.code === "ENOENT") return false;
        throw err;
    }
};

const handleNewFile = async (uri, user) => {
    try {
        const targetUri = uri || vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(os.homedir());
        if (targetUri.scheme !== "file") return;

        const pathValue = targetUri.fsPath + path.sep;
        const filepath = await vscode.window.showInputBox({ value: pathValue, valueSelection: [pathValue.length, pathValue.length], prompt: "File path" });
        
        if (!filepath || filepath.endsWith(path.sep)) return;

        const emptyContent = await vscode.workspace.encode("");
        await sudoWriteFile(filepath, emptyContent, user);
        
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(filepath));
        showOperationSuccess(`File created successfully as ${user}.`);
    } catch (err) {
        showOperationError("Create file", err);
    }
};

const handleNewFolder = async (uri, user) => {
    try {
        const targetUri = uri || vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(os.homedir());
        if (targetUri.scheme !== "file") return;

        const pathValue = targetUri.fsPath + path.sep;
        const folderpath = await vscode.window.showInputBox({ value: pathValue, valueSelection: [pathValue.length, pathValue.length], prompt: "Folder path" });

        if (!folderpath) return;

        await sudoCreateFolder(folderpath, user);
        showOperationSuccess(`Folder created successfully as ${user}.`);
    } catch (err) {
        showOperationError("Create folder", err);
    }
};

// ============================================================================
// EXTENSION ACTIVATION
// ============================================================================
exports.activate = (context) => {
    log("Extension activated", "INFO");
    let lastUser = "";

    // Sudo access check
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.checkSudo", async () => {
        try {
            await withProgress("Checking sudo access...", async () => {
                await createSudoPromise(getSudoCommand(), ["-v"], "Check sudo access");
            });
            showOperationSuccess("Sudo access is available for this Remote - SSH account.");
        } catch (err) {
            showOperationError("Sudo access check", err);
        }
    }));

    // Save as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.saveFile", async (arg) => {
        const user = typeof arg === "string" ? arg : "root";
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;

        if (!["file", "untitled"].includes(editor.document.uri.scheme)) {
            return vscode.commands.executeCommand("workbench.action.files.save");
        }

        try {
            const fileContent = await vscode.workspace.encode(editor.document.getText(), { encoding: editor.document.encoding });
            
            if (!editor.document.isUntitled) {
                await sudoWriteFile(editor.document.fileName, fileContent, user);
                await vscode.commands.executeCommand("workbench.action.files.revert");
            } else {
                const defaultUri = editor.document.uri.scheme === "untitled" ? undefined : editor.document.uri;
                const input = await vscode.window.showSaveDialog({ defaultUri });
                if (!input) return;

                await sudoWriteFile(input.fsPath, fileContent, user);
                const newDoc = await vscode.workspace.openTextDocument(input.fsPath);
                await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
                await vscode.window.showTextDocument(newDoc, editor.viewColumn);
            }
            showOperationSuccess(`Saved successfully as ${user}.`);
        } catch (err) {
            showOperationError("Save", err);
        }
    }));

    // Save as User
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.saveFileAsUser", async () => {
        const user = (lastUser = (await vscode.window.showInputBox({ value: lastUser, placeHolder: "username" })) || "");
        if (user) {
            await vscode.commands.executeCommand("remote-root.saveFile", user);
        }
    }));

    // New Items as Root / User
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFile", uri => handleNewFile(uri, "root")));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFileAsUser", async uri => {
        const user = (lastUser = (await vscode.window.showInputBox({ value: lastUser, placeHolder: "username" })) || "");
        if (user) await handleNewFile(uri, user);
    }));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFolder", uri => handleNewFolder(uri, "root")));
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.newFolderAsUser", async uri => {
        const user = (lastUser = (await vscode.window.showInputBox({ value: lastUser, placeHolder: "username" })) || "");
        if (user) await handleNewFolder(uri, user);
    }));

    // Move as Root
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.move", async (uri, selectedUris) => {
        let operation = "Move";
        try {
            let targetPaths = selectedUris?.length ? selectedUris.filter(u => u.scheme === "file").map(u => u.fsPath) : (uri?.scheme === "file" ? [uri.fsPath] : await getTargetPath(undefined, true));
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Move ${countItems(targetPaths.length)}`;

            const defaultDest = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(targetPaths[0]))?.uri.fsPath || path.dirname(targetPaths[0]);
            const destPath = await vscode.window.showInputBox({ prompt: `Move ${countItems(targetPaths.length)} to`, value: defaultDest + path.sep });
            
            if (!destPath?.trim()) return;
            if (await vscode.window.showWarningMessage(`Move ${countItems(targetPaths.length)} to ${destPath}?`, { modal: true }, "Yes") !== "Yes") return;

            await withProgress(`Moving ${countItems(targetPaths.length)}...`, async () => {
                await sudoExec(["mkdir", "-p", destPath]);
                await sudoMove(targetPaths, destPath, "root");
            });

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
            const targetPaths = selectedUris?.length
                ? [...new Set(selectedUris.filter(selectedUri => selectedUri.scheme === "file").map(selectedUri => selectedUri.fsPath))]
                : [uri?.scheme === "file" ? uri.fsPath : await getTargetPath(uri)].filter(Boolean);
            if (targetPaths.length === 0) return;

            for (const targetPath of targetPaths) {
                if (!(await pathExists(targetPath))) {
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

                if (await pathExists(change.newPath)) {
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
            let targetPaths = selectedUris?.length ? selectedUris.filter(u => u.scheme === "file").map(u => u.fsPath) : (uri?.scheme === "file" ? [uri.fsPath] : await getTargetPath(undefined, true));
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Delete ${countItems(targetPaths.length)}`;

            if (await vscode.window.showWarningMessage(`⚠️ Permanently delete ${countItems(targetPaths.length)}?`, { modal: true }, "Yes") !== "Yes") return;

            await sudoDelete(targetPaths, "root");
            showOperationSuccess(`${countItems(targetPaths.length)} deleted successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Chmod
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.chmod", async (uri, selectedUris) => {
        let operation = "Change permissions";
        try {
            let targetPaths = selectedUris?.length ? selectedUris.filter(u => u.scheme === "file").map(u => u.fsPath) : (uri?.scheme === "file" ? [uri.fsPath] : await getTargetPath(undefined, true));
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Change permissions for ${countItems(targetPaths.length)}`;

            const mode = await vscode.window.showInputBox({ prompt: "Permissions (e.g., 0755, u+x)" });
            if (!mode) return;
            if (!validateChmodMode(mode)) throw new Error("Invalid format. Use octal (e.g., 0755) or symbolic (e.g., u+x).");

            let scope = "Selected item(s) only";
            let isDirectory = false;
            for (const p of targetPaths) {
                if (await pathExists(p) && (await fs.promises.stat(p)).isDirectory()) {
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

            showOperationSuccess(`Permissions updated for ${countItems(targetPaths.length)}.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Chown
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.chown", async (uri, selectedUris) => {
        let operation = "Change ownership";
        try {
            let targetPaths = selectedUris?.length ? selectedUris.filter(u => u.scheme === "file").map(u => u.fsPath) : (uri?.scheme === "file" ? [uri.fsPath] : await getTargetPath(undefined, true));
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Change ownership for ${countItems(targetPaths.length)}`;

            const owner = await vscode.window.showInputBox({ prompt: "Owner:group (e.g., www-data:www-data, 82:82)" });
            if (!owner) return;
            if (!validateOwnerFormat(owner)) throw new Error("Invalid format. Use user:group or uid:gid.");

            let scope = "Selected item(s) only";
            let isDirectory = false;
            for (const p of targetPaths) {
                if (await pathExists(p) && (await fs.promises.stat(p)).isDirectory()) {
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

            showOperationSuccess(`Ownership updated for ${countItems(targetPaths.length)}.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Compress
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.compress", async (uri, selectedUris) => {
        let operation = "Compress";
        try {
            let targetPaths = selectedUris?.length ? selectedUris.filter(u => u.scheme === "file").map(u => u.fsPath) : (uri?.scheme === "file" ? [uri.fsPath] : await getTargetPath(undefined, true));
            if (!targetPaths || targetPaths.length === 0) return;
            operation = `Compress ${countItems(targetPaths.length)}`;

            const defaultArchive = path.join(path.dirname(targetPaths[0]), (targetPaths.length === 1 ? path.basename(targetPaths[0]) : "archive") + ".tar.gz");
            const archivePath = await vscode.window.showInputBox({ prompt: "Archive destination", value: defaultArchive });
            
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
                    args = ["tar", "-C", parentDir, "--zstd", "-cf", archivePath, ...baseNames];
                } else if (lowerPath.endsWith(".tar.lzma")) {
                    args = ["tar", "-C", parentDir, "--lzma", "-cf", archivePath, ...baseNames];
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

            showOperationSuccess(`Compressed ${countItems(targetPaths.length)} into an archive successfully.`);
        } catch (err) {
            showOperationError(operation, err);
        }
    }));

    // Extract
    context.subscriptions.push(vscode.commands.registerCommand("remote-root.extract", async (uri) => {
        try {
            const targetPath = uri?.fsPath || await getTargetPath(uri);
            if (!targetPath || !(await pathExists(targetPath))) return;

            const destPath = await vscode.window.showInputBox({ prompt: "Extraction destination", value: path.dirname(targetPath) });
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
                    args = ["tar", "--zstd", "-xf", targetPath, "-C", destPath];
                } else if (lowerPath.endsWith(".tar.lzma")) {
                    args = ["tar", "--lzma", "-xf", targetPath, "-C", destPath];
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