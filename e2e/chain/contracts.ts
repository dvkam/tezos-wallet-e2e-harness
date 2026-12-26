// Test contracts. The Michelson text was typechecked and converted to Micheline JSON by
// octez-client 25.2 (`typecheck script`, `convert script ... from michelson to json`).
// `offline.micheline-parser` checks that each lane parses the text to the same JSON.

type Micheline = { prim: string; args?: Micheline[]; annots?: string[] } | { int: string } | { string: string } | { bytes: string } | Micheline[]

// Counter with failing, event, lambda and oddly named entrypoints, and two views.
export const sinkMichelson = `parameter (or (or (or (nat %increment) (unit %fail_string))
                  (or (nat %fail_nat) (unit %fail_pair)))
              (or (or (string %emit) (bytes %store_bytes))
                  (or (string %store_string)
                      (or (lambda %run unit unit)
                          (or (nat %toString)
                              (or (nat %constructor) (nat %abcdefghijklmnopqrstuvwxyz01234)))))));
storage (pair (nat %counter) (pair (bytes %blob) (string %text)));
code { UNPAIR ;
       IF_LEFT
         { IF_LEFT
             { IF_LEFT
                 { SWAP ; UNPAIR ; DIG 2 ; ADD ; PAIR ; NIL operation ; PAIR }
                 { DROP 2 ; PUSH string "boom" ; FAILWITH } }
             { IF_LEFT
                 { SWAP ; DROP ; FAILWITH }
                 { DROP 2 ; PUSH (pair nat string) (Pair 42 "pair-payload") ; FAILWITH } } }
         { IF_LEFT
             { IF_LEFT
                 { EMIT %note string ; SWAP ; NIL operation ; DIG 2 ; CONS ; PAIR }
                 { SWAP ; UNPAIR ; SWAP ; CDR ; DIG 2 ; PAIR ; SWAP ; PAIR ; NIL operation ; PAIR } }
             { IF_LEFT
                 { SWAP ; UNPAIR ; SWAP ; CAR ; DIG 2 ; SWAP ; PAIR ; SWAP ; PAIR ; NIL operation ; PAIR }
                 { IF_LEFT
                     { UNIT ; EXEC ; DROP ; NIL operation ; PAIR }
                     { IF_LEFT
                         { SWAP ; UNPAIR ; DIG 2 ; ADD ; PAIR ; NIL operation ; PAIR }
                         { IF_LEFT
                             { SWAP ; UNPAIR ; DIG 2 ; ADD ; PAIR ; NIL operation ; PAIR }
                             { SWAP ; UNPAIR ; DIG 2 ; ADD ; PAIR ; NIL operation ; PAIR } } } } } } } ;
view "get_counter" unit nat { CDR ; CAR } ;
view "add" nat nat { UNPAIR ; SWAP ; CAR ; ADD } ;`
export const sinkCode: Micheline[] = [{"prim":"parameter","args":[{"prim":"or","args":[{"prim":"or","args":[{"prim":"or","args":[{"prim":"nat","annots":["%increment"]},{"prim":"unit","annots":["%fail_string"]}]},{"prim":"or","args":[{"prim":"nat","annots":["%fail_nat"]},{"prim":"unit","annots":["%fail_pair"]}]}]},{"prim":"or","args":[{"prim":"or","args":[{"prim":"string","annots":["%emit"]},{"prim":"bytes","annots":["%store_bytes"]}]},{"prim":"or","args":[{"prim":"string","annots":["%store_string"]},{"prim":"or","args":[{"prim":"lambda","args":[{"prim":"unit"},{"prim":"unit"}],"annots":["%run"]},{"prim":"or","args":[{"prim":"nat","annots":["%toString"]},{"prim":"or","args":[{"prim":"nat","annots":["%constructor"]},{"prim":"nat","annots":["%abcdefghijklmnopqrstuvwxyz01234"]}]}]}]}]}]}]}]},{"prim":"storage","args":[{"prim":"pair","args":[{"prim":"nat","annots":["%counter"]},{"prim":"pair","args":[{"prim":"bytes","annots":["%blob"]},{"prim":"string","annots":["%text"]}]}]}]},{"prim":"code","args":[[{"prim":"UNPAIR"},{"prim":"IF_LEFT","args":[[{"prim":"IF_LEFT","args":[[{"prim":"IF_LEFT","args":[[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"ADD"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"DROP","args":[{"int":"2"}]},{"prim":"PUSH","args":[{"prim":"string"},{"string":"boom"}]},{"prim":"FAILWITH"}]]}],[{"prim":"IF_LEFT","args":[[{"prim":"SWAP"},{"prim":"DROP"},{"prim":"FAILWITH"}],[{"prim":"DROP","args":[{"int":"2"}]},{"prim":"PUSH","args":[{"prim":"pair","args":[{"prim":"nat"},{"prim":"string"}]},{"prim":"Pair","args":[{"int":"42"},{"string":"pair-payload"}]}]},{"prim":"FAILWITH"}]]}]]}],[{"prim":"IF_LEFT","args":[[{"prim":"IF_LEFT","args":[[{"prim":"EMIT","args":[{"prim":"string"}],"annots":["%note"]},{"prim":"SWAP"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"CONS"},{"prim":"PAIR"}],[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"SWAP"},{"prim":"CDR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"PAIR"},{"prim":"SWAP"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}]]}],[{"prim":"IF_LEFT","args":[[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"SWAP"},{"prim":"CAR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"SWAP"},{"prim":"PAIR"},{"prim":"SWAP"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"IF_LEFT","args":[[{"prim":"UNIT"},{"prim":"EXEC"},{"prim":"DROP"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"IF_LEFT","args":[[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"ADD"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"IF_LEFT","args":[[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"ADD"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"SWAP"},{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"ADD"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}]]}]]}]]}]]}]]}]]}]]},{"prim":"view","args":[{"string":"get_counter"},{"prim":"unit"},{"prim":"nat"},[{"prim":"CDR"},{"prim":"CAR"}]]},{"prim":"view","args":[{"string":"add"},{"prim":"nat"},{"prim":"nat"},[{"prim":"UNPAIR"},{"prim":"SWAP"},{"prim":"CAR"},{"prim":"ADD"}]]}]

// Two big maps, one keyed by string and one by a pair.
export const ledgerMichelson = `parameter (or (pair %set_name string nat) (pair %set_pair (pair address nat) bytes));
storage (pair (big_map %by_name string nat) (big_map %by_pair (pair address nat) bytes));
code { UNPAIR ;
       IF_LEFT
         { UNPAIR ; DIG 2 ; UNPAIR ; DIG 3 ; SOME ; DIG 3 ; UPDATE ; PAIR ; NIL operation ; PAIR }
         { UNPAIR ; DIG 2 ; UNPAIR ; SWAP ; DIG 3 ; SOME ; DIG 3 ; UPDATE ; SWAP ; PAIR ; NIL operation ; PAIR } } ;`
export const ledgerCode: Micheline[] = [{"prim":"parameter","args":[{"prim":"or","args":[{"prim":"pair","args":[{"prim":"string"},{"prim":"nat"}],"annots":["%set_name"]},{"prim":"pair","args":[{"prim":"pair","args":[{"prim":"address"},{"prim":"nat"}]},{"prim":"bytes"}],"annots":["%set_pair"]}]}]},{"prim":"storage","args":[{"prim":"pair","args":[{"prim":"big_map","args":[{"prim":"string"},{"prim":"nat"}],"annots":["%by_name"]},{"prim":"big_map","args":[{"prim":"pair","args":[{"prim":"address"},{"prim":"nat"}]},{"prim":"bytes"}],"annots":["%by_pair"]}]}]},{"prim":"code","args":[[{"prim":"UNPAIR"},{"prim":"IF_LEFT","args":[[{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"3"}]},{"prim":"SOME"},{"prim":"DIG","args":[{"int":"3"}]},{"prim":"UPDATE"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}],[{"prim":"UNPAIR"},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"UNPAIR"},{"prim":"SWAP"},{"prim":"DIG","args":[{"int":"3"}]},{"prim":"SOME"},{"prim":"DIG","args":[{"int":"3"}]},{"prim":"UPDATE"},{"prim":"SWAP"},{"prim":"PAIR"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}]]}]]}]

// Mints a ticket to the sender and accepts it back.
export const ticketsMichelson = `parameter (or (nat %mint) (ticket %receive string));
storage (option (ticket string));
code { UNPAIR ;
       IF_LEFT
         { PUSH string "sdk" ; TICKET ; ASSERT_SOME ;
           SENDER ; CONTRACT (ticket string) ; ASSERT_SOME ;
           PUSH mutez 0 ; DIG 2 ; TRANSFER_TOKENS ;
           NIL operation ; SWAP ; CONS ; PAIR }
         { SWAP ; DROP ; SOME ; NIL operation ; PAIR } } ;`
export const ticketsCode: Micheline[] = [{"prim":"parameter","args":[{"prim":"or","args":[{"prim":"nat","annots":["%mint"]},{"prim":"ticket","args":[{"prim":"string"}],"annots":["%receive"]}]}]},{"prim":"storage","args":[{"prim":"option","args":[{"prim":"ticket","args":[{"prim":"string"}]}]}]},{"prim":"code","args":[[{"prim":"UNPAIR"},{"prim":"IF_LEFT","args":[[{"prim":"PUSH","args":[{"prim":"string"},{"string":"sdk"}]},{"prim":"TICKET"},[{"prim":"IF_NONE","args":[[[{"prim":"UNIT"},{"prim":"FAILWITH"}]],[]]}],{"prim":"SENDER"},{"prim":"CONTRACT","args":[{"prim":"ticket","args":[{"prim":"string"}]}]},[{"prim":"IF_NONE","args":[[[{"prim":"UNIT"},{"prim":"FAILWITH"}]],[]]}],{"prim":"PUSH","args":[{"prim":"mutez"},{"int":"0"}]},{"prim":"DIG","args":[{"int":"2"}]},{"prim":"TRANSFER_TOKENS"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"SWAP"},{"prim":"CONS"},{"prim":"PAIR"}],[{"prim":"SWAP"},{"prim":"DROP"},{"prim":"SOME"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"PAIR"}]]}]]}]

// Calls `fail_string` of the contract at the given address. Its own code succeeds, so the only
// failure of a call is in the internal operation.
export const forwarderMichelson = `parameter address;
storage unit;
code { CAR ;
       CONTRACT %fail_string unit ;
       IF_NONE { PUSH string "no fail_string entrypoint" ; FAILWITH } {} ;
       PUSH mutez 0 ;
       UNIT ;
       TRANSFER_TOKENS ;
       NIL operation ;
       SWAP ;
       CONS ;
       UNIT ;
       SWAP ;
       PAIR }`
export const forwarderCode: Micheline[] = [{"prim":"parameter","args":[{"prim":"address"}]},{"prim":"storage","args":[{"prim":"unit"}]},{"prim":"code","args":[[{"prim":"CAR"},{"prim":"CONTRACT","args":[{"prim":"unit"}],"annots":["%fail_string"]},{"prim":"IF_NONE","args":[[{"prim":"PUSH","args":[{"prim":"string"},{"string":"no fail_string entrypoint"}]},{"prim":"FAILWITH"}],[]]},{"prim":"PUSH","args":[{"prim":"mutez"},{"int":"0"}]},{"prim":"UNIT"},{"prim":"TRANSFER_TOKENS"},{"prim":"NIL","args":[{"prim":"operation"}]},{"prim":"SWAP"},{"prim":"CONS"},{"prim":"UNIT"},{"prim":"SWAP"},{"prim":"PAIR"}]]}]

export const contracts = {
  sink: { michelson: sinkMichelson, code: sinkCode },
  ledger: { michelson: ledgerMichelson, code: ledgerCode },
  tickets: { michelson: ticketsMichelson, code: ticketsCode },
  forwarder: { michelson: forwarderMichelson, code: forwarderCode }
} as const
