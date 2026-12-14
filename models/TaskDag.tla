------------------------------ MODULE TaskDag ------------------------------
EXTENDS Naturals, FiniteSets
VARIABLES ready, commonBase, readers, owners, phase, autoFix, round, attempt
vars == <<ready, commonBase, readers, owners, phase, autoFix, round, attempt>>
Workers == {1, 2}
Parents == {1, 2}
Terminal == {"failed", "completed"}
Init == /\ ready = {} /\ commonBase = FALSE /\ readers = {} /\ owners = {}
        /\ phase = "pending" /\ autoFix \in BOOLEAN /\ round = 1 /\ attempt = 0
ParentDone(parent) ==
    /\ parent \notin ready /\ ready' = ready \cup {parent}
    /\ UNCHANGED <<commonBase, readers, owners, phase, autoFix, round, attempt>>
Merge == /\ ready = Parents /\ ~commonBase /\ commonBase' = TRUE
         /\ UNCHANGED <<ready, readers, owners, phase, autoFix, round, attempt>>
Read(worker) ==
    /\ ready = Parents /\ phase = "pending" /\ worker \notin readers
    /\ readers' = readers \cup {worker}
    /\ UNCHANGED <<ready, commonBase, owners, phase, autoFix, round, attempt>>
Commit(worker) ==
    /\ worker \in readers /\ readers' = readers \ {worker}
    /\ IF phase = "pending"
          THEN /\ owners' = owners \cup {worker} /\ phase' = "claimed"
               /\ attempt' = attempt + 1
          ELSE UNCHANGED <<owners, phase, attempt>>
    /\ UNCHANGED <<ready, commonBase, autoFix, round>>
Defer == /\ phase = "claimed" /\ ~commonBase /\ phase' = "pending"
         /\ owners' = {} /\ attempt' = attempt - 1
         /\ UNCHANGED <<ready, commonBase, readers, autoFix, round>>
Run == /\ commonBase /\ phase \in {"claimed", "running"}
       /\ phase' = IF phase = "claimed" THEN "running" ELSE "verifying"
       /\ UNCHANGED <<ready, commonBase, readers, owners, autoFix, round, attempt>>
Fix == /\ phase = "verifying" /\ autoFix /\ round = 1
       /\ phase' = "running" /\ round' = round + 1
       /\ UNCHANGED <<ready, commonBase, readers, owners, autoFix, attempt>>
Finish == /\ phase = "verifying" /\ phase' \in Terminal /\ owners' = {}
          /\ UNCHANGED <<ready, commonBase, readers, autoFix, round, attempt>>
Next == \/ \E parent \in Parents : ParentDone(parent)
        \/ \E worker \in Workers : Read(worker) \/ Commit(worker)
        \/ Merge \/ Defer \/ Run \/ Fix \/ Finish
        \/ /\ phase \in Terminal /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars
Safe == /\ Cardinality(owners) <= 1
        /\ (owners = {}) = (phase \in Terminal \cup {"pending"})
        /\ (phase # "pending" => ready = Parents)
        /\ (phase \in {"running", "verifying"} => commonBase)
        /\ attempt = (IF phase = "pending" THEN 0 ELSE 1)
        /\ round \in (IF autoFix THEN 1..2 ELSE {1})
Final == [][(phase \in Terminal => phase' = phase)]_vars
=============================================================================
