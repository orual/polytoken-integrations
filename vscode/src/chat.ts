import * as vscode from "vscode";
import type { SessionId } from "./identity";
import { chooseProject, events, native, resumeSession, workspace, type SessionRef } from "./sessions";
import { record, streamPart } from "./protocol";

function previous(context: vscode.ChatContext): SessionRef | undefined {
  for (let i = context.history.length - 1; i >= 0; i--) {
    const turn = context.history[i];
    if (turn instanceof vscode.ChatResponseTurn && turn.participant === "orual.polytoken.agent") {
      const ref: unknown = turn.result.metadata?.polytoken;
      if (record(ref) && typeof ref.sessionId === "string" && typeof ref.projectPath === "string") {
        return { sessionId: ref.sessionId as SessionId, projectPath: ref.projectPath };
      }
    }
  }
}

function prompt(request: vscode.ChatRequest) {
  const parts = [request.prompt];
  for (const { value } of request.references) {
    if (value instanceof vscode.Uri) parts.push(`File: ${value.fsPath}`);
    else if (value instanceof vscode.Location) {
      parts.push(`File: ${value.uri.fsPath}, lines ${value.range.start.line + 1}–${value.range.end.line + 1}`);
    } else if (typeof value === "string") parts.push(value);
    else throw new Error("This attachment type is not supported by Polytoken Chat.");
  }
  return parts.join("\n\n");
}

export function participant(refresh: () => void) {
  return vscode.chat.createChatParticipant("orual.polytoken.agent", async (request, context, stream, token) => {
    let ref = previous(context);
    try {
      const text = prompt(request);
      const folder = ref ? workspace(ref.projectPath) : await chooseProject();
      if (!folder || token.isCancellationRequested) return;
      if (!await native.cliPath()) {
        stream.markdown("Set up Polytoken on this workspace host, then send your message again.");
        stream.button({ command: "polytoken.setup", title: "Install and Set Up" });
        return;
      }
      const projectPath = folder.uri.fsPath;
      const session = ref ? await resumeSession(projectPath, ref.sessionId) : await native.createSession(projectPath);
      ref = { projectPath, sessionId: session.id };
      let cancellation: vscode.Disposable | undefined;
      try {
        refresh();
        stream.button({ command: "polytoken.openSession", arguments: [ref], title: "Open in Polytoken" });
        if (!token.isCancellationRequested) {
          const id = await session.prompt(text);
          const cancel = async () => {
            try {
              await session.cancel(id);
            } catch (error) {
              void vscode.window.showErrorMessage(`Polytoken: could not confirm cancellation. ${error}`);
            } finally {
              await session.detach();
            }
          };
          if (token.isCancellationRequested) await cancel();
          else {
            cancellation = token.onCancellationRequested(cancel);
            for await (const event of events(session)) {
              if (event.prompt_id !== id || event.subagent_handle) continue;
              if (event.type === "content_block_delta") {
                const part = streamPart(event.delta);
                if (part?.kind === "text") stream.markdown(part.text);
              } else if (event.type === "tool_call" && typeof event.name === "string") {
                stream.progress(`Running ${event.name}`);
              } else if (event.type === "interrogative" || event.type === "ask_user_question") {
                stream.button({ command: "polytoken.openSession", title: "Answer in Polytoken", arguments: [ref] });
              } else if (event.type === "turn_outcome_v1") {
                if (event.outcome !== "completed" && event.outcome !== "cancelled") throw new Error(`Turn ${event.outcome}`);
                break;
              }
            }
          }
        }
      } finally {
        cancellation?.dispose();
        await session.detach();
      }
    } catch (error) {
      if (!token.isCancellationRequested) {
        return { errorDetails: { message: String(error) }, metadata: { polytoken: ref } };
      }
    }
    return { metadata: { polytoken: ref } };
  });
}
