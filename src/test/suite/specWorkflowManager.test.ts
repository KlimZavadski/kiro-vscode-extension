/**
 * Spec prompts must stay open when the chat webview still has focus.
 */

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SpecWorkflowManager } from '../../spec/specWorkflowManager';
import { CliManager } from '../../cli/cliManager';
import { ChatPanelProvider } from '../../chat/chatPanelProvider';

suite('SpecWorkflowManager', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('name and description prompts ignore focus loss from the chat webview', async () => {
        const showInputBox = sandbox.stub(vscode.window, 'showInputBox');
        showInputBox.onCall(0).resolves('user-auth');
        showInputBox.onCall(1).resolves(undefined);

        const manager = new SpecWorkflowManager(
            {} as CliManager,
            {} as ChatPanelProvider
        );

        await manager.startWorkflow();

        assert.strictEqual(showInputBox.callCount, 2);
        const nameOptions = showInputBox.getCall(0).args[0] as vscode.InputBoxOptions;
        const descriptionOptions = showInputBox.getCall(1).args[0] as vscode.InputBoxOptions;
        assert.strictEqual(nameOptions.ignoreFocusOut, true);
        assert.strictEqual(descriptionOptions.ignoreFocusOut, true);
    });
});
