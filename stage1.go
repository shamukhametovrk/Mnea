package main

func (s snapshot) sections()          {}
func (s snapshot) addTerms(string, M) {}
func (r *request) work() M {
	usage("В этой сборке доступны init, status, schema, show BRD и view.")
	return nil
}
