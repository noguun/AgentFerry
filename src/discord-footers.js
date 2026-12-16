export const handoffFooter = 'agentferry-handoff/v2';
export const approvalFooter = 'agentferry-approval/v1';
export const statusFooter = id => 'agentferry-status/v1:' + id;

export const isHandoffFooter = text => text === handoffFooter;
export const isStatusFooter = (text, id) => text === statusFooter(id);
export const isSystemFooter = text => /^(?:agentferry-|alert:)/.test(text || '');
