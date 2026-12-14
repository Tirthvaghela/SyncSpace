// The profile the frontend reads. Never includes hashes or internal fields.
export const publicUser = ({ _id, name, firstName, initials, email, color }) => ({ id: String(_id), name, firstName, initials, email, color });
