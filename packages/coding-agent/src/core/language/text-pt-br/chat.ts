/**
 * The Brazilian Portuguese words of the conversation that is not the root chat: the title beside the target it names,
 * the chip that switches back, the status lines and hints under the input, and the header, memory line and empty-chat
 * hint of a bot chat and a team chat. Prose around a command changes; the command never does.
 */

import type { InterfaceText } from "../interface-text.ts";
import { COMMON } from "./common.ts";
import { PANES } from "./panes.ts";

export const CHAT = {
	conversation: "Conversa",
	conversationRoot: "Conversa · Mente",
	conversationOf: (badge: string) => `Conversa · ${badge}`,
	rootBadge: "Mente (raiz)",
	botBadge: (agentId: string, state: string) => `Bot: ${agentId} · ${state}`,
	botBadgeOnly: (agentId: string) => `Bot: ${agentId}`,
	teamBadge: (teamId: string, bots: number) => `Equipe: ${teamId} (${bots} ${bots === 1 ? "bot" : "bots"})`,
	teamBadgeOnly: (teamId: string) => `Equipe: ${teamId}`,
	switchBack: "Conversas · Mente ↩",
	switchCount: (count: number) => `Conversas (${count})`,
	switchChip: "Conversas",
	switchedToRoot: "A conversa ativa agora é com a Mente (raiz).",
	sessionSwitching: "Mensagem não enviada. Aguarde a troca de sessão e confira o destino antes de enviar.",
	rootSendInterrupted: "A conversa mudou antes do envio para a Mente. Você pode reenviar a mensagem com segurança.",
	rootSendPending:
		"Antes de trocar de sessão, aguarde o envio da mensagem para a Mente ou reabra a conversa original para recuperar o rascunho.",
	sentRemote: (agentId: string) => `Enviado para ${agentId}; a resposta volta aqui.`,
	sentStarted: "ele começou a trabalhar nisso",
	sentFollowedUp: "adicionado à conversa dele",
	sentSteered: "enviado enquanto ele trabalha",
	sentQueued: "na fila para ele",
	sentToBot: (agentId: string, how: string, modelRef: string) => `Enviado para ${agentId}: ${how} (${modelRef}).`,
	sentToHost: (agentId: string, pid: number, sessionId?: string) =>
		`Entregue ao hospedeiro de ${agentId} em outra sessão (${sessionId ? `${sessionId.slice(0, 8)}, ` : ""}processo ${pid}); ele responde no chat do bot.`,
	sentToTeam: (teamId: string, delivered: number, failed: number) =>
		`Enviado para a equipe ${teamId} (entregue a ${delivered} ${delivered === 1 ? "membro" : "membros"}${failed === 0 ? "" : `, ${failed} ${failed === 1 ? "entrega falhou" : "entregas falharam"}`}).`,
	writingAnswer: "escrevendo a resposta",
	messagesTo: (target: string) => `mensagem para ${target}`,
	messagesPeer: "mensagem para um peer",
	liveBotChat: (agentId: string) => `● CONVERSA AO VIVO COM O BOT · ${agentId}`,
	remote: PANES.roster.remote,
	botFacts: (model: string, thinking: string, state: string) => ` · ${model} · raciocínio ${thinking} · ${state}`,
	unknownModel: "modelo desconhecido",
	defaultThinking: "padrão",
	unknownState: "desconhecido",
	teams: (ids: string) => `Equipes: ${ids}`,
	routines: (list: string) => `Rotinas: ${list}`,
	/** A linha de progresso de uma rotina, parte por parte; o texto de cada parte é o que a execução ou o dono gravou. */
	routineProgress: {
		position: (text: string) => `posição: ${text}`,
		next: (text: string) => `próximo passo: ${text}`,
		ownerNote: (text: string) => `sua anotação: ${text}`,
		recurringSnag: (seenCount: number, what: string, remedy: string | undefined) =>
			`problema recorrente (${seenCount === 1 ? "1 vez" : `${seenCount} vezes`}): ${what}${remedy === undefined ? "" : `; solução tentada: ${remedy}`}`,
		untrusted: "escrito em parte por uma execução que leu texto de terceiros",
	},
	routine: {
		every: (interval: string) => `a cada ${interval}`,
		onceAt: (instant: string) => `uma vez em ${instant}`,
		calendar: (cron: string, timeZone: string) => `"${cron}" em ${timeZone}`,
		branch: (name: string) => `branch ${name}`,
		ownPullRequests: "pull requests próprios",
		by: (authors: string) => `por ${authors}`,
		github: (kinds: string, scope: string) => `no GitHub ${kinds}${scope ? ` (${scope})` : ""}`,
		ci: (conclusions: string, workflowPath: string | undefined) =>
			`no CI ${conclusions}${workflowPath === undefined ? "" : ` de ${workflowPath}`}`,
		mainSessionOnly: "Rotinas da sessão principal pertencem à ferramenta de rotinas do dono.",
	},
	/** Uma espera de rotina nas palavras do dono; o modelo lê a sua própria grafia dos mesmos fatos. */
	watch: {
		globChanged: (name: string) => `acompanhando mudanças nos arquivos que casam com ${name}`,
		globCreated: (name: string) => `aguardando um arquivo que casa com ${name} aparecer`,
		globRemoved: (name: string) => `aguardando os arquivos que casam com ${name} serem removidos`,
		fileChanged: (name: string) => `acompanhando mudanças em ${name}`,
		fileCreated: (name: string) => `aguardando ${name} aparecer`,
		fileRemoved: (name: string) => `aguardando ${name} ser removido`,
		processExit: "aguardando um processo gerenciado terminar",
		pidExit: (every: string, pid: number) => `verificando a cada ${every} se o processo ${pid} terminou`,
		port: (port: number, host: string | undefined, every: string, opens: boolean) =>
			`verificando a cada ${every} se a porta ${port}${host === undefined ? "" : ` em ${host}`} ${opens ? "abriu" : "fechou"}`,
		commandCheck: (every: string) => `rodando uma verificação por comando a cada ${every}`,
		http: (host: string, every: string) => `verificando ${host} a cada ${every}`,
		fired: {
			fileCreated: (label: string) => `Um arquivo acompanhado apareceu${label}`,
			fileRemoved: (label: string) => `Um arquivo acompanhado foi removido${label}`,
			fileChanged: (label: string) => `Um arquivo acompanhado mudou${label}`,
			manyChanged: (label: string) => `Uma pasta ou um padrão de arquivos acompanhado mudou${label}`,
			processExit: "Um processo acompanhado terminou",
			port: (opens: boolean, label: string) =>
				`Uma porta acompanhada agora está ${opens ? "aberta" : "fechada"}${label}`,
			commandPasses: "Uma verificação por comando acompanhada agora passa",
			pageMatches: (label: string) => `Uma página acompanhada agora confere${label}`,
		},
		github: {
			run: (runId: number, repo: string) => `execução ${runId} do GitHub em ${repo}`,
			ci: (sha: string) => `o CI do commit ${sha}`,
			release: (tag: string, repo: string | undefined) => `release ${tag}${repo === undefined ? "" : ` de ${repo}`}`,
			jobUnread: {
				"no-reader":
					"o GitHub não pode ser lido nesta sessão (nenhum checkout do GitHub foi encontrado aqui, ou o comando gh não está disponível)",
				"attempt-gone": "a sessão não guarda mais a identificação da tentativa de CI",
				"read-failed": "a leitura dos jobs no GitHub falhou",
			},
			runEnded: (subject, conclusion, failedJob, jobUnread, detail) =>
				`${subject} terminou: ${conclusion}${failedJob !== undefined ? ` (job com falha: ${failedJob})` : jobUnread !== undefined ? ` (não foi possível ler o job com falha: ${jobUnread}${detail === undefined ? "" : `: ${detail}`})` : ""}`,
			released: (subject: string, prerelease: boolean) =>
				`${subject} foi publicada${prerelease ? " como pré-release" : ""}`,
		},
		phone: {
			lead: "Monitoramento",
			timedOut: "chegou ao prazo sem resultado",
			doneAfterDeadline: (result: string) => `${result} (só se soube depois do prazo)`,
			failing: (failures: number) => `não pôde ser verificado ${failures} vezes seguidas; continua tentando`,
		},
		autoArmFailed: (reason: string) =>
			`Os monitoramentos do trabalho externo de uma chamada de ferramenta não foram armados ou não foram informados: ${reason}`,
	},
	daemonBuildRunning: (build: string | undefined) =>
		build === undefined ? "build sem identificação (um build anterior)" : `build ${build}`,
	daemonBuildSession: (running: string, session: string | undefined) =>
		`${running}; esta sessão roda ${session ?? "um build desconhecido"}`,
	alwaysOnMode: (autostart: string) => `routines.away.autostart está em ${autostart}`,
	alwaysOnMissing: (mode: string, unavailable: string | undefined) =>
		unavailable === undefined
			? `Sempre ativo: não instalado (${mode}); \`/bot daemon service install\` instala.`
			: `Sempre ativo: não instalado (${mode}); não é possível instalar aqui: ${unavailable}`,
	alwaysOnInstalled: (path: string, current: boolean, mode: string, lingerOff: boolean) =>
		`Sempre ativo: instalado em ${path}${current ? "" : " (uma definição antiga; a próxima instalação substitui)"} (${mode}).${lingerOff ? " O lingering está desligado: o serviço roda do login ao logout." : ""}`,
	memory: (path: string) => `Memória: ${path}`,
	resumedVia: (reference: string) => `Retomado de ${reference}`,
	directChatHint: (agentId: string) =>
		`Conversa direta ativa: o que você enviar aqui vai direto para ${agentId} · /chat root ou Alt+A volta para a Mente · /bot stop ${agentId} para parar`,
	noMessagesWith: (agentId: string) =>
		`  Nenhuma mensagem com ${agentId} ainda. Escreva abaixo e tecle Enter para mandar mensagem direto para ${agentId}.`,
	waitingToStart: "aguardando para começar",
	starting: "começando",
	noMembers: COMMON.noMembers,
	teamHint: "Escreva para falar com todos · @bot para um só · /chat root volta para a Mente",
	noTeamMessages: (teamId: string) =>
		`  Nenhuma mensagem na equipe ${teamId} ainda. Escreva abaixo e tecle Enter para mandar mensagem para a equipe.`,
} satisfies InterfaceText["chat"];
