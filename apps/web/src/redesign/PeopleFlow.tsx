import { useId, useState, type Ref } from "react";

import { createGroupDM, getOrCreateDirectDM, searchDMCandidates } from "../chat/chatApi";
import type { DMCandidate } from "../chat/chatTypes";
import {
  limitGroupTitleInput,
  MAX_GROUP_MEMBERS,
  MIN_GROUP_MEMBERS,
  toggleGroupMember,
} from "../chat/dmGroupForm";
import GroupAvatar from "../chat/GroupAvatar";
import GroupAvatarPicker from "../chat/GroupAvatarPicker";
import {
  AUTOMATIC_IDENTITY,
  identityIncomplete,
  persistedEmoji,
  type GroupIdentity,
} from "../chat/groupIdentity";
import { groupErrorMessage, openErrorMessage } from "../chat/newConversationErrors";
import { CandidateIdentity, PeopleSearchResults } from "../chat/PeopleSearch";
import { useMemberSearch } from "../chat/useMemberPicker";
import { useSingleSubmission } from "../chat/useSingleSubmission";

const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

function hintFor(count: number): string {
  if (count === 0) return "Escolha uma pessoa, ou mais para um grupo.";
  if (count < MIN_GROUP_MEMBERS) return "Escolha mais alguém para criar um grupo.";
  if (count >= MAX_GROUP_MEMBERS) return `Limite de ${MAX_GROUP_MEMBERS} pessoas atingido.`;
  return `Com ${MIN_GROUP_MEMBERS} ou mais pessoas, vira um grupo. Até ${MAX_GROUP_MEMBERS}.`;
}

function GroupNameField({
  title,
  identity,
  currentUserId,
  disabled,
  onTitleChange,
  onIdentityChange,
}: {
  title: string;
  identity: GroupIdentity;
  currentUserId: string;
  disabled: boolean;
  onTitleChange: (title: string) => void;
  onIdentityChange: (identity: GroupIdentity) => void;
}) {
  const [picking, setPicking] = useState(false);
  const pickerId = useId();
  // The server calls an untitled group this; the picture says the same.
  const name = title.trim() || "Grupo DM";
  return (
    <div className="people-group">
      <button
        type="button"
        className="people-group__picture"
        aria-label="Imagem do grupo"
        aria-expanded={picking}
        aria-controls={pickerId}
        disabled={disabled}
        onClick={() => setPicking(!picking)}
      >
        <GroupAvatar name={name} emoji={persistedEmoji(identity)} />
      </button>
      <label htmlFor="new-dm-group-name">Nome do grupo (opcional)</label>
      <input
        id="new-dm-group-name"
        type="text"
        autoComplete="off"
        placeholder="Ex.: Infraestrutura"
        value={title}
        disabled={disabled}
        onChange={(event) => onTitleChange(limitGroupTitleInput(event.target.value))}
      />
      <div id={pickerId} className="people-group__picker" hidden={!picking}>
        {picking && (
          <GroupAvatarPicker
            name={name}
            identity={identity}
            currentUserId={currentUserId}
            disabled={disabled}
            onChange={onIdentityChange}
          />
        )}
      </div>
    </div>
  );
}

/**
 * "Nova conversa" → Pessoas (issue #1386): one person opens the direct
 * conversation, two or more make a group, on the same screen. The two calls, the
 * limits and what each refusal says are the ones the separate flows use.
 */
export function PeopleFlow({
  active,
  currentUserId,
  workspaceId,
  inputRef,
  onOpened,
  onPendingChange,
}: {
  /** False while Canal is shown: the choice stays, the search stops. */
  active: boolean;
  currentUserId: string;
  workspaceId: string;
  inputRef: Ref<HTMLInputElement>;
  onOpened: (conversationId: string) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const search = useMemberSearch({
    search: searchDMCandidates,
    excludedUserIds: [currentUserId],
    enabled: active,
    minLength: 0,
  });
  const submission = useSingleSubmission(onPendingChange);
  const [selected, setSelected] = useState<DMCandidate[]>([]);
  const [title, setTitle] = useState("");
  const [identity, setIdentity] = useState<GroupIdentity>(AUTOMATIC_IDENTITY);
  const busy = submission.pending;
  const group = selected.length >= MIN_GROUP_MEMBERS;
  const full = selected.length >= MAX_GROUP_MEMBERS;

  function toggle(person: DMCandidate) {
    submission.setError("");
    setSelected((current) => toggleGroupMember(current, person));
  }

  function submit() {
    if (group) {
      const ids = selected.map((person) => person.userId);
      submission.run(
        (signal) => createGroupDM(ids, title, persistedEmoji(identity), signal),
        onOpened,
        groupErrorMessage,
      );
      return;
    }
    const [person] = selected;
    if (!person) return;
    submission.run(
      (signal) =>
        getOrCreateDirectDM(person.userId, signal).then((result) => result.conversationId),
      onOpened,
      openErrorMessage,
    );
  }

  return (
    <>
      <div className="new-dm-dialog__search">
        <div className="people-to">
          <span aria-hidden="true">Para</span>
          {selected.length > 0 && (
            <ul className="new-dm-dialog__chips" aria-label="Pessoas selecionadas">
              {selected.map((person) => (
                <li key={person.userId} className="new-dm-dialog__chip">
                  <CandidateIdentity candidate={person} workspaceId={workspaceId} />
                  <button
                    type="button"
                    aria-label={`Remover ${person.displayName}`}
                    disabled={busy}
                    onClick={() => toggle(person)}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <input
            ref={inputRef}
            id="new-dm-search"
            type="search"
            aria-label="Pesquisar pessoa"
            autoComplete="off"
            maxLength={64}
            placeholder={selected.length ? "Adicionar mais alguém" : "Busque por nome ou sobrenome"}
            value={search.query}
            onChange={(event) => {
              search.setQuery(event.target.value);
              submission.setError("");
            }}
          />
        </div>
        {group && (
          <GroupNameField
            title={title}
            identity={identity}
            currentUserId={currentUserId}
            disabled={busy}
            onTitleChange={setTitle}
            onIdentityChange={setIdentity}
          />
        )}
      </div>
      <PeopleSearchResults
        search={search}
        submitError={submission.error}
        renderCandidate={(person) => {
          const picked = selected.some(({ userId }) => userId === person.userId);
          return (
            <button
              type="button"
              aria-pressed={picked}
              disabled={busy || (full && !picked)}
              onClick={() => toggle(person)}
            >
              <CandidateIdentity candidate={person} workspaceId={workspaceId} />
              {picked && <Icon name="check" />}
            </button>
          );
        }}
      />
      <footer className="new-dm-dialog__footer">
        <p className="new-dm-dialog__footer-hint" role="status">
          {hintFor(selected.length)}
        </p>
        <button
          type="button"
          className="new-dm-dialog__submit"
          disabled={busy || selected.length === 0 || (group && identityIncomplete(identity))}
          aria-busy={busy}
          onClick={submit}
        >
          {submitLabel(group, busy)}
        </button>
      </footer>
    </>
  );
}

function submitLabel(group: boolean, busy: boolean): string {
  if (busy) return group ? "Criando…" : "Abrindo…";
  return group ? "Criar grupo" : "Conversar";
}
