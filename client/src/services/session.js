// Tells the other tabs of this browser who just signed in.
const channel = new BroadcastChannel('syncspace.session');

export const announceSignIn = (userId) => channel.postMessage({ userId });
export const onSignInElsewhere = (fn) => { channel.onmessage = ({ data }) => fn(data.userId); };
