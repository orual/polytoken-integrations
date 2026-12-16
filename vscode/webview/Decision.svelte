<script lang="ts">
  import type { DecisionRequest } from "../src/decision";
  let { request, busy, onanswer, openPlan, annotations = "", edited = false }: {
    request: DecisionRequest;
    busy: boolean;
    onanswer: (answer: object) => void;
    openPlan: () => void;
    annotations?: string;
    edited?: boolean;
  } = $props();

  let selections = $state<Record<string, string[]>>({});
  let texts = $state<Record<string, string>>({});
  const instance = $props.id();
  let clarification = $state<string | null>(null);
  let customClarification = $state(false);
  let clarificationText = $state("");
  let feedback = $state("");

  let batchValid = $derived(request.type === "ask_user_question" && request.payload.questions.every(q =>
    (selections["$" + q.id]?.length ?? 0) > 0 || (q.allow_free_text !== false && !!texts["$" + q.id]?.trim())
  ));

  function select(id: string, option: string, multiple: boolean, checked: boolean) {
    const key = "$" + id;
    const previous = selections[key] ?? [];
    selections[key] = multiple ? (checked ? [...previous, option] : previous.filter(item => item !== option)) : [option];
  }

  function submitBatch() {
    if (request.type !== "ask_user_question" || !batchValid || busy) return;
    onanswer({
      kind: "ask_user_question_answers",
      answers: request.payload.questions.map(q => ({
        question_id: q.id,
        ...(selections["$" + q.id]?.length ? { selected_option_ids: selections["$" + q.id] } : {}),
        ...(q.allow_free_text !== false && texts["$" + q.id]?.trim() ? { free_text: texts["$" + q.id] } : {}),
      })),
    });
  }

  function submitClarification() {
    if (busy) return;
    if (customClarification && clarificationText.trim()) {
      onanswer({ kind: "clarification_text", text: clarificationText });
    } else if (!customClarification && clarification !== null) {
      onanswer({ kind: "clarification_choice", choice: clarification });
    }
  }

  function submitPlan(planChoice: string) {
    const combinedFeedback = [feedback, annotations].filter(text => text.trim()).join("\n\n");
    if (busy || !planChoice || (planChoice === "refuse" && !combinedFeedback)) return;
    onanswer({
      kind: "plan_handoff_answer",
      decision: planChoice === "refuse" ? { refuse: { feedback: combinedFeedback } } : planChoice,
    });
  }

</script>

<section class="decision" aria-label="Input requested">
  {#if request.type === "ask_user_question"}
    <form onsubmit={(event) => { event.preventDefault(); submitBatch(); }}>
      {#each request.payload.questions as question (question.id)}
        <fieldset disabled={busy}>
          <legend>{question.question}</legend>
          {#if question.context}<p class="detail">{question.context}</p>{/if}
          {#each question.options ?? [] as option (option.id)}
            <label class="option">
              <input type={question.mode === "multi_select" ? "checkbox" : "radio"}
                name={instance + "-question-" + question.id} checked={selections["$" + question.id]?.includes(option.id) ?? false}
                onchange={(event) => select(question.id, option.id, question.mode === "multi_select", event.currentTarget.checked)} />
              <span><span>{option.label}</span>
                {#if option.description}<span class="detail">{option.description}</span>{/if}
                {#if option.justification}<span class="detail">{option.justification}</span>{/if}
              </span>
            </label>
          {/each}
          {#if question.allow_free_text !== false}
            <label class="text-label">
              {question.mode === "text" || !question.options?.length ? "Your answer" : "Custom answer (optional if an option is selected)"}
              <textarea rows="2" bind:value={texts["$" + question.id]}></textarea>
            </label>
          {/if}
        </fieldset>
      {/each}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onanswer({ kind: "cancel" })}>Cancel</button>
        <button class="primary" type="submit" disabled={busy || !batchValid}>Send answers</button>
      </div>
    </form>
  {:else if request.interrogative_type === "confirmation"}
    <strong>{request.question}</strong>
    <div class="actions">
      <button disabled={busy} onclick={() => onanswer({ kind: "confirmation_answer", confirmed: false })}>No</button>
      <button class="primary" disabled={busy} onclick={() => onanswer({ kind: "confirmation_answer", confirmed: true })}>Yes</button>
    </div>
  {:else if request.interrogative_type === "capability"}
    <strong>{request.question}</strong>
    {#if request.extension_context}
      <p>{request.extension_context.extension_name}</p>
      <p class="detail">{request.extension_context.manifest_summary}</p>
      <ul>{#each request.extension_context.capabilities as capability}<li>{capability}</li>{/each}</ul>
      {#if request.extension_context.signature?.status === "signed"}
        <p class="detail">Signed by: {request.extension_context.signature.identity}</p>
      {:else if request.extension_context.signature?.status === "unsigned"}
        <p class="detail">Unsigned package</p>
      {/if}
      {#if request.extension_context.plugin_package_digest}<p class="detail">Package digest: {request.extension_context.plugin_package_digest}</p>{/if}
    {/if}
    <p class="detail">Granted capabilities may persist.</p>
    <div class="actions">
      <button disabled={busy} onclick={() => onanswer({ kind: "capability_answer", granted: false })}>Deny</button>
      <button class="primary" disabled={busy} onclick={() => onanswer({ kind: "capability_answer", granted: true })}>Grant capabilities</button>
    </div>
  {:else if request.interrogative_type === "clarification"}
    <form onsubmit={(event) => { event.preventDefault(); submitClarification(); }}>
      <fieldset disabled={busy}>
        <legend>{request.question}</legend>
        {#each request.clarification_options ?? [] as option (option.key)}
          <label class="option">
            <input type="radio" name={instance + "-clarification"} checked={!customClarification && clarification === option.key}
              onchange={() => { clarification = option.key; customClarification = false; }} />
            <span><span>{option.label}</span>
              {#if option.description}<span class="detail">{option.description}</span>{/if}
              {#if option.justification}<span class="detail">{option.justification}</span>{/if}
            </span>
          </label>
        {/each}
        {#if request.clarification_options?.length}
          <label class="option"><input type="radio" name={instance + "-clarification"} checked={customClarification} onchange={() => customClarification = true} />Custom answer</label>
        {/if}
        <label class="text-label">
          {#if !request.clarification_options?.length}Your answer{/if}
          <textarea rows="2" aria-label={request.clarification_options?.length ? "Custom answer" : undefined} bind:value={clarificationText} oninput={() => customClarification = true} onfocus={() => customClarification = true}></textarea>
        </label>
      </fieldset>
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onanswer({ kind: "cancel" })}>Cancel</button>
        <button class="primary" type="submit" disabled={busy || (customClarification ? !clarificationText.trim() : clarification === null)}>Send answer</button>
      </div>
    </form>
  {:else if request.interrogative_type === "goal_proposal"}
    <strong>{request.goal_proposal.title}</strong>
    {#if request.question !== request.goal_proposal.title}<p>{request.question}</p>{/if}
    <p class="detail">Proposed summary</p>
    <p>{request.goal_proposal.proposed_summary}</p>
    {#if request.goal_proposal.proposed_file_path}<p class="detail">Proposed file: {request.goal_proposal.proposed_file_path}</p>{/if}
    <div class="actions">
      <button disabled={busy} onclick={() => onanswer({ kind: "goal_proposal_answer", accepted: false })}>{request.goal_proposal.action_labels.reject}</button>
      <button class="primary" disabled={busy} onclick={() => onanswer({ kind: "goal_proposal_answer", accepted: true })}>{request.goal_proposal.action_labels.accept}</button>
    </div>
  {:else if request.interrogative_type === "plan_handoff"}
    <form onsubmit={(event) => { event.preventDefault(); submitPlan("refuse"); }}>
      <strong>{request.plan_handoff.title}</strong>
      {#if request.question !== request.plan_handoff.title}<p>{request.question}</p>{/if}
      <div><button class="link" type="button" onclick={openPlan}>Open plan</button></div>
      <fieldset disabled={busy}>
        <label class="text-label">Feedback<textarea rows="2" bind:value={feedback} placeholder="Add feedback on the plan"></textarea></label>
        {#if annotations.trim()}<details><summary>Review notes and edits</summary><p>{annotations}</p></details>{/if}
        {#if edited}<p class="detail">Submit your edits for a fresh review before implementing.</p>{/if}
      </fieldset>
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => submitPlan("cancel")}>Cancel handoff</button>
        <button type="button" disabled={busy || edited} onclick={() => submitPlan("implement_current_context")}>{request.plan_handoff.action_labels.implement_current_context}</button>
        <button type="button" disabled={busy || edited} onclick={() => submitPlan("implement_new_context")}>{request.plan_handoff.action_labels.implement_new_context}</button>
        <button class="primary" type="submit" disabled={busy || (!feedback.trim() && !annotations.trim())}>Submit review</button>
      </div>
    </form>
  {/if}
  {#if busy}<p class="detail" role="status">Sending response…</p>{/if}
</section>

<style>
  .decision { padding: 8px 10px; background: var(--vscode-editorWidget-background); overflow-wrap: anywhere; }
  p { margin: 5px 0; white-space: pre-wrap; }
  strong, legend { font-weight: 600; }
  fieldset { border: 0; padding: 0; margin: 8px 0; min-width: 0; }
  fieldset:first-child { margin-top: 0; }
  legend { padding: 0; white-space: pre-wrap; }
  .detail { display: block; color: var(--vscode-descriptionForeground); font-size: 0.92em; white-space: pre-wrap; }
  .option { display: flex; align-items: flex-start; gap: 7px; margin: 3px 0; padding: 4px 6px; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
  .option:hover { background: var(--vscode-list-hoverBackground); }
  .option:has(input:checked) { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .option:has(input:focus-visible) { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  input { appearance: none; flex: none; width: 14px; height: 14px; margin: 2px 0 0; border: 1px solid var(--vscode-checkbox-border, var(--vscode-input-foreground)); background: var(--vscode-checkbox-background); display: grid; place-content: center; }
  input[type="radio"] { border-radius: 50%; }
  input[type="checkbox"] { border-radius: 3px; }
  input:checked { border-color: var(--vscode-focusBorder); }
  input:checked::before { content: ""; width: 6px; height: 6px; background: currentColor; }
  input[type="radio"]:checked::before { border-radius: 50%; }
  input:focus-visible { outline: none; }
  @media (forced-colors: active) {
    input { appearance: auto; display: block; }
    input:checked::before { content: none; }
  }
  .text-label { display: block; margin-top: 7px; }
  textarea { display: block; box-sizing: border-box; width: 100%; margin-top: 4px; padding: 5px 6px; resize: none; field-sizing: content; max-height: 20vh; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 0; border-radius: 3px; font: inherit; }
  ul { margin: 5px 0; padding-left: 20px; }
  .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-top: 8px; }
  button { font: inherit; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; padding: 4px 9px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button.link { border: 0; padding: 2px 0; color: var(--vscode-textLink-foreground); background: transparent; text-align: left; overflow-wrap: anywhere; }
  button.link:hover { text-decoration: underline; background: transparent; }
</style>
