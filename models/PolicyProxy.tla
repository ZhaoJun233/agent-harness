---------------------------- MODULE PolicyProxy ----------------------------
EXTENDS Naturals
VARIABLES task, issued, pending, live, cache, reused
vars == <<task, issued, pending, live, cache, reused>>
Requests == {1, 2}
Init == /\ task = 1 /\ issued = {} /\ pending = {} /\ live = {}
        /\ cache = 0 /\ reused = {}
Ask(key) == /\ task <= 2 /\ key \notin issued /\ cache = 0
            /\ issued' = issued \cup {key} /\ pending' = pending \cup {key}
            /\ live' = live \cup {key} /\ UNCHANGED <<task, cache, reused>>
Disconnect(key) == /\ key \in live /\ live' = live \ {key}
                   /\ pending' = pending \ {key}
                   /\ UNCHANGED <<task, issued, cache, reused>>
Resolve(key, remember) ==
    /\ key \in pending /\ pending' = pending \ {key}
    /\ cache' = IF remember THEN task ELSE cache
    /\ UNCHANGED <<task, issued, live, reused>>
Reuse == /\ task <= 2 /\ cache # 0 /\ reused' = reused \cup {<<cache, task>>}
         /\ UNCHANGED <<task, issued, pending, live, cache>>
Retire == /\ task <= 2 /\ task' = task + 1
          /\ cache' = 0 /\ pending' = {} /\ live' = {} /\ issued' = {}
          /\ UNCHANGED reused
Next == \/ \E key \in Requests : Ask(key) \/ Disconnect(key)
                                   \/ (\E remember \in BOOLEAN : Resolve(key, remember))
        \/ Reuse \/ Retire
        \/ /\ task = 3 /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars
        /\ \A key \in Requests : WF_vars(Disconnect(key))
Safe == /\ pending \subseteq live /\ live \subseteq issued
        /\ reused \subseteq {<<1, 1>>, <<2, 2>>}
        /\ cache \in {0, task}
Settled == \A key \in Requests : (key \in pending) ~> (key \notin pending)
=============================================================================
