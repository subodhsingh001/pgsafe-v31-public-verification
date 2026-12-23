const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');

async function activate() {
  const output = process.env.PGSAFE_ACTIVATION_RECEIPT;
  const target = 'sukoaa.pg-safe-migrate-vscode';
  const command = 'pgSafeMigrate.generatePlan';
  const obs = {
    vscode: vscode.version, arch: process.arch, platform: process.platform,
    executable: process.execPath, trusted: vscode.workspace.isTrusted,
    workspace: vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath),
    document: vscode.window.activeTextEditor?.document.languageId
  };
  const save = () => fs.writeFileSync(output, JSON.stringify(obs));
  if (!output || !path.isAbsolute(output)) throw new Error('Missing diagnostic output path');
  const getExtension = () => vscode.extensions.getExtension(target);
  const metadata = extension => extension && {
    id: extension.id, version: extension.packageJSON.version, path: extension.extensionPath,
    main: extension.packageJSON.main, activationEvents: extension.packageJSON.activationEvents,
    commands: extension.packageJSON.contributes?.commands,
    dependencies: extension.packageJSON.extensionDependencies ?? [],
    trust: extension.packageJSON.capabilities?.untrustedWorkspaces
  };
  obs.installed = metadata(getExtension());
  obs.activeAtStartup = getExtension()?.isActive ?? false;
  save();
  const inspect = async () => {
    obs.trusted = vscode.workspace.isTrusted;
    if (obs.trusted) {
      const registrationDeadline = Date.now() + 7000;
      while (!getExtension() && Date.now() < registrationDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const extension = getExtension();
    obs.installed = metadata(extension);
    if (extension && obs.trusted) {
      const deadline = Date.now() + 7000;
      while (!extension.isActive && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      obs.naturalActivation = extension.isActive;
      if (!extension.isActive) {
        try {
          await Promise.race([extension.activate(), new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('Activation deadline exceeded')), 12_000);
            timer.unref();
          })]);
        } catch (error) {
          obs.exception = String(error.stack ?? error).slice(0, 5000);
        }
      }
      obs.active = extension.isActive;
      obs.commandRegistered = (await vscode.commands.getCommands(true)).includes(command);
    }
    obs.finished = true;
    save();
  };
  if (!obs.trusted) {
    const listener = vscode.workspace.onDidGrantWorkspaceTrust(async () => {
      listener.dispose();
      obs.trustGranted = true;
      await inspect();
    });
  } else {
    await inspect();
  }
}
module.exports = { activate };
