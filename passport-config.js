const localStrategy = require('passport-local').Strategy
const bcrypt = require('bcrypt')

function initialize(passport, db){
    const authenticateUser = async (email, password, done) =>{
        db.query("SELECT user_id, role, status, password FROM user WHERE email = ?", [email], async (err,result) =>{
            if(err) return done(err);
            if (result.length === 0) {
                return done(null, false, {message: 'No user with this email'})
            }
            const user = result[0];
            try{
                if(await bcrypt.compare(password, user.password)){
                    return done(null, user)
                }else{
                    return done(null, false, {message: 'Password incorrect'})
                }
            }catch (e){
                return done(e)
            }
        })
    }
    passport.use(new localStrategy({ usernameField: 'email'}, 
    authenticateUser))
    passport.serializeUser((user, done) => done(null, user.user_id))
    passport.deserializeUser((user_id, done) => {
        db.query("SELECT user_id, name, email, role, points, rank_level FROM user WHERE user_id = ? AND status = 'active'", [user_id], (err,result) =>{
            if (err) return done(err)
            return done(null, result[0] || false)
        })
    })
}

module.exports = initialize
