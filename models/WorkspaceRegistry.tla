------------------------- MODULE WorkspaceRegistry -------------------------
EXTENDS Naturals
VARIABLES mounted, focus, draining, busy, seen
vars == <<mounted, focus, draining, busy, seen>>
Repos == {1, 2}
Init == /\ mounted = Repos /\ focus = 1 /\ draining = {}
        /\ busy = {} /\ seen = [repo \in Repos |-> 0]

Focus(repo) == /\ repo \in mounted /\ focus # repo /\ focus' = repo
               /\ UNCHANGED <<mounted, draining, busy, seen>>
Start(repo) == /\ repo \in mounted \ (draining \cup busy)
               /\ busy' = busy \cup {repo}
               /\ UNCHANGED <<mounted, focus, draining, seen>>
Release(repo) == /\ repo \in busy /\ busy' = busy \ {repo}
                 /\ UNCHANGED <<mounted, focus, draining, seen>>
Drain(repo) == /\ repo \in mounted \ draining
               /\ draining' = draining \cup {repo}
               /\ UNCHANGED <<mounted, focus, busy, seen>>
Close(repo) == /\ repo \in draining \ busy
               /\ mounted' = mounted \ {repo}
               /\ draining' = draining \ {repo}
               /\ focus' = IF focus # repo THEN focus
                            ELSE IF mounted' = {} THEN 0
                            ELSE CHOOSE other \in mounted' : TRUE
               /\ UNCHANGED <<busy, seen>>

Receive(repo, version) ==
    /\ repo \in mounted
    /\ seen' = [seen EXCEPT ![repo] = IF version > @ THEN version ELSE @]
    /\ UNCHANGED <<mounted, focus, draining, busy>>
Next == \/ \E repo \in Repos :
            \/ Focus(repo) \/ Start(repo) \/ Release(repo) \/ Drain(repo) \/ Close(repo)
            \/ \E version \in 1..3 : Receive(repo, version)
        \/ /\ mounted = {} /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars
        /\ \A repo \in Repos : WF_vars(Release(repo)) /\ WF_vars(Close(repo))
Safe == /\ busy \subseteq mounted /\ draining \subseteq mounted
        /\ IF mounted = {} THEN focus = 0 ELSE focus \in mounted
Ordered == [][\A repo \in Repos : seen'[repo] >= seen[repo]]_vars
Gate == [][(busy' \ busy) \cap draining = {}]_vars
Drained == \A repo \in Repos : (repo \in draining) ~> (repo \notin mounted)
=============================================================================
